const { db } = require('../models/db')
const ActivityLogger = require('../services/activityLogger')
const fragranceService = require('../services/fragranceService')
const { hojeLocal } = require('../utils/localDate')

// ─── CÓDIGO DO PROJETO (SKU) ──────────────────────────────────────────────────
// Formato "PFM - 00001" (prefixo + 5 dígitos). A tela de Projetos
// (`pages/projetos.js`, campo opcional de texto livre) manda `sku: null` quando
// o usuário deixa em branco, e a importação por planilha — que preenchia o resto
// — saiu de uso em 02/11/2026. Projeto sem código fica de fora da junção
// produto↔envase (`bottlings.product_ref = products.sku`), usada na Fila de
// Produção, no estoque acabado, no vínculo lote↔envase e no catálogo público.
// Por isso aqui a gente preenche o que vier em branco, sem tirar do usuário a
// liberdade de informar o código à mão.
//
// Política: MAX + 1. Os ~30 buracos da numeração herdada da planilha seguem
// buracos — isto é "o próximo livre acima do maior", não um contador. A variante
// fora do padrão ("PFM - 00001,1") casa o prefixo, lê 00001 e não afeta o máximo.
const SKU_PREFIX   = 'PFM - '
const SKU_DIGITS   = 5
const SKU_LOCK_KEY = 528431   // chave do advisory lock que serializa a geração

function formatSku (n) {
  return `${SKU_PREFIX}${String(n).padStart(SKU_DIGITS, '0')}`
}

// Gera o próximo código DENTRO da transação recebida. `products.sku` não tem
// índice único (a migration 20260513_004 só cria índice comum), então dois
// cadastros simultâneos poderiam ler o mesmo máximo e gerar o mesmo código. O
// advisory lock de transação serializa a geração sem precisar de migration nem
// de tabela de contador — e é liberado sozinho no commit/rollback.
async function generateNextSku (trx) {
  await trx.raw('SELECT pg_advisory_xact_lock(?)', [SKU_LOCK_KEY])
  const { rows } = await trx.raw(
    `SELECT COUNT(*)::int AS casam,
            MAX(substring(sku from '^PFM *- *([0-9]+)')::int) AS max
       FROM products
      WHERE sku ~ '^PFM *- *[0-9]+'`
  )
  const casam = rows?.[0]?.casam ?? 0
  const max   = rows?.[0]?.max

  // Guarda contra o modo de falha SILENCIOSO: se existe sku no padrão mas o MAX
  // veio nulo, a leitura está errada — e aí o fallback "começa do 1" geraria
  // `PFM - 00001`, que JÁ EXISTE em produção, pendurando o projeto novo nos
  // envases de outro. Falhar alto é melhor que colidir em silêncio.
  if (casam > 0 && (max === null || max === undefined)) {
    throw new Error('Não foi possível ler o maior código de projeto (products.sku) para gerar o próximo')
  }

  return formatSku((parseInt(max) || 0) + 1)
}

// ─── LIST PRODUCTS ────────────────────────────────────────────────────────────
async function list(req, res) {
  try {
    const { search, gender, active } = req.query
    
    let query = db('products as p')
      .leftJoin('formulas as f', 'f.product_id', 'p.id')
      .select(
        'p.*',
        db.raw('COUNT(f.id) as formula_count'),
        db.raw('COUNT(CASE WHEN f.validated = true THEN 1 END) as validated_formulas')
      )
      .groupBy('p.id')
      .orderBy('p.project_name', 'asc')

    if (search) {
      query = query.where(function() {
        this.where('p.project_name', 'ilike', `%${search}%`)
          .orWhere('p.inspiration_brand', 'ilike', `%${search}%`)
          .orWhere('p.inspiration_name', 'ilike', `%${search}%`)
          .orWhere('p.commercial_name', 'ilike', `%${search}%`)
      })
    }
    if (gender) query = query.where('p.gender', gender)
    if (active !== undefined) query = query.where('p.active', active === 'true')

    const products = await query

    if (products.length > 0) {
      const productIds = products.map(p => p.id)
      const committed = await db('order_items as oi')
        .join('orders as o', 'o.id', 'oi.order_id')
        .leftJoin(
          db('order_item_bottlings')
            .select('order_item_id')
            .sum('quantity as total_linked')
            .groupBy('order_item_id')
            .as('oib_sum'),
          'oib_sum.order_item_id', 'oi.id'
        )
        .whereIn('oi.product_id', productIds)
        .whereIn('o.status', ['Pending', 'Confirmed', 'In Production', 'Ready'])
        .groupBy('oi.product_id')
        .select('oi.product_id', db.raw('COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oib_sum.total_linked, 0))), 0) as committed_quantity'))
      const committedMap = Object.fromEntries(committed.map(r => [r.product_id, r.committed_quantity]))
      products.forEach(p => { p.committed_quantity = committedMap[p.id] || 0 })

      // Total de ML em estoque = soma de remaining_ml de TODOS os lotes do projeto
      // (exclui Finalizados, que já não têm saldo). Fonte única de verdade p/ a coluna
      // "Estoque (ml)" na tela de projetos.
      const mlRows = await db('batches')
        .whereIn('product_id', productIds)
        .whereNot('status', 'Finalizado')
        .groupBy('product_id')
        .select('product_id', db.raw('COALESCE(SUM(remaining_ml), 0) as total_ml'), db.raw('COUNT(*) as batch_count'))
      const mlMap = Object.fromEntries(mlRows.map(r => [r.product_id, r]))
      products.forEach(p => {
        p.total_ml    = parseFloat(mlMap[p.id]?.total_ml || 0)
        p.batch_count = parseInt(mlMap[p.id]?.batch_count || 0)
      })
    }

    res.json(products)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── GET ONE PRODUCT ──────────────────────────────────────────────────────────
async function getOne(req, res) {
  try {
    const product = await db('products')
      .where('id', parseInt(req.params.id))
      .first()
    
    if (!product) {
      return res.status(404).json({ error: 'Product not found' })
    }
    
    // Buscar fórmulas do produto
    const formulas = await db('formulas as f')
      .leftJoin('batches as b', 'b.formula_id', 'f.id')
      .select(
        'f.*',
        db.raw('COUNT(b.id) as batch_count'),
        db.raw('SUM(b.remaining_ml) as total_remaining_ml')
      )
      .where('f.product_id', product.id)
      .groupBy('f.id')
      .orderBy('f.created_at', 'desc')
    
    product.formulas = formulas
    res.json(product)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── CREATE PRODUCT ───────────────────────────────────────────────────────────
async function create(req, res) {
  try {
    const {
      project_name,
      inspiration_brand = '',
      inspiration_name = '',
      commercial_name = '',
      sku = null,
      gender = 'Unissex',
      catalog_status = null,
      bottle_photo_url = null,
      original_photo_url = null,
      main_accords = '',
      perfumer = '',
      launch_year = null,
      day_night_profile = null,
      narrative = '',
      top_notes = '',
      heart_notes = '',
      base_notes = '',
      notes = ''
    } = req.body

    // Gera o código só quando vem vazio: sku informado à mão na tela, ou vindo
    // da importação, continua sendo respeitado como está. Lock e insert na
    // MESMA transação para dois cadastros simultâneos não lerem o mesmo máximo.
    const product = await db.transaction(async trx => {
      const finalSku = (typeof sku === 'string' && sku.trim())
        ? sku.trim()
        : await generateNextSku(trx)

      const [row] = await trx('products').insert({
        project_name,
        inspiration_brand,
        inspiration_name,
        commercial_name,
        sku: finalSku,
        gender,
        catalog_status,
        bottle_photo_url,
        original_photo_url,
        main_accords,
        perfumer,
        launch_year,
        day_night_profile,
        narrative,
        top_notes,
        heart_notes,
        base_notes,
        notes,
        active: true
      }).returning('*')
      return row
    })

    // Log da criação
    await ActivityLogger.logCreate('product', product.id, project_name, product)

    // Auto-criar entradas na tabela de preços para cada tipo de embalagem ativo
    try {
      const packagingTypes = await db('packaging_types').where('active', true).orderBy('volume_ml', 'asc')
      if (packagingTypes.length > 0) {
        const today = hojeLocal()
        await db('price_lists').insert(packagingTypes.map(pt => ({
          product_id:        product.id,
          packaging_type_id: pt.id,
          volume_ml:         parseFloat(pt.volume_ml),
          price:             pt.suggested_price ? parseFloat(pt.suggested_price) : 0,
          valid_from:        today,
        })))
      }
    } catch { /* não bloqueia a criação do produto */ }

    res.status(201).json(product)
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
}

// ─── UPDATE PRODUCT ───────────────────────────────────────────────────────────
async function update(req, res) {
  try {
    const product = await db('products').where('id', parseInt(req.params.id)).first()
    if (!product) {
      return res.status(404).json({ error: 'Product not found' })
    }
    
    const updateData = { ...req.body }
    updateData.updated_at = db.fn.now()
    
    const [updated] = await db('products')
      .where('id', parseInt(req.params.id))
      .update(updateData)
      .returning('*')
    
    // Log da atualização
    await ActivityLogger.logUpdate('product', product.id, product.project_name, product, updated)
    
    res.json(updated)
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
}

// ─── DELETE PRODUCT ───────────────────────────────────────────────────────────
async function remove(req, res) {
  try {
    const id = parseInt(req.params.id)
    const product = await db('products').where('id', id).first()
    if (!product) {
      return res.status(404).json({ error: 'Product not found' })
    }

    // formulas tem CASCADE mas batches tem RESTRICT em formulas — verifica indiretamente
    const batchViaFormulaCount = await db('batches as b')
      .join('formulas as f', 'f.id', 'b.formula_id')
      .where('f.product_id', id)
      .count('* as total').first()
    if (parseInt(batchViaFormulaCount.total) > 0) {
      return res.status(409).json({ error: 'Produto não pode ser excluído pois possui lotes de produção vinculados. Exclua os lotes primeiro.' })
    }

    // Ordens automáticas geradas pelo motor de decisão — cascateia junto com o produto
    await db('bottling_orders').where({ product_id: id }).del()
    await db('production_orders')
      .whereIn('formula_id', db('formulas').where({ product_id: id }).select('id'))
      .del()

    await db('products').where('id', id).del()
    await ActivityLogger.logDelete('product', id, product.project_name, product)
    res.json({ message: 'Product deleted successfully' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── PRODUCT STATS ────────────────────────────────────────────────────────────
async function stats(req, res) {
  try {
    const totalProducts = await db('products').count('* as count').first()
    const activeProducts = await db('products').where('active', true).count('* as count').first()
    
    const genderStats = await db('products')
      .select('gender')
      .count('* as count')
      .where('active', true)
      .groupBy('gender')
    
    const formulaStats = await db('formulas as f')
      .join('products as p', 'p.id', 'f.product_id')
      .where('p.active', true)
      .count('* as total_formulas')
      .first()
      
    const validatedFormulas = await db('formulas as f')
      .join('products as p', 'p.id', 'f.product_id')
      .where('p.active', true)
      .where('f.validated', true)
      .count('* as validated_formulas')
      .first()
    
    res.json({
      total_products: parseInt(totalProducts.count),
      active_products: parseInt(activeProducts.count),
      by_gender: genderStats,
      formulas: {
        total: parseInt(formulaStats.total_formulas || 0),
        validated: parseInt(validatedFormulas.validated_formulas || 0)
      }
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── FRAGRANCE LOOKUP ─────────────────────────────────────────────────────────
async function fragranceLookup(req, res) {
  try {
    const product = await db('products').where('id', parseInt(req.params.id)).first()
    if (!product) return res.status(404).json({ error: 'Produto não encontrado' })

    if (!product.inspiration_name) {
      return res.status(422).json({ error: 'Preencha o campo "Nome Inspiração" antes de buscar dados externos' })
    }

    const result = await fragranceService.lookup(product.inspiration_name, product.inspiration_brand)

    if (!result) {
      return res.json({ found: false, message: 'Nenhum resultado encontrado na Fragella para esse perfume' })
    }

    res.json(result)
  } catch (error) {
    const msg = error.response?.status === 401
      ? 'API key inválida — verifique a variável FRAGELLA_API_KEY'
      : error.message
    res.status(500).json({ error: msg })
  }
}

module.exports = {
  list,
  getOne,
  create,
  update,
  remove,
  stats,
  fragranceLookup,
}