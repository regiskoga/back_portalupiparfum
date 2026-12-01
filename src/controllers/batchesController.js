const { db } = require('../models/db')
const ActivityLogger = require('../services/activityLogger')
const { tickAutoFinishMaceration, parseLocalDate, todayLocal, dayDiff } = require('../services/macerationService')
const { hojeLocal, diaDe, diffDias, somaDias } = require('../utils/localDate')

async function getParam (key, defaultValue) {
  const row = await db('parameters').where('key', key).first()
  return row ? row.value : String(defaultValue)
}

function buildMacerationInfo (batch, macerationDays, today) {
  const startDate = parseLocalDate(batch.maceration_start)
  const endDate   = parseLocalDate(batch.maceration_end)
  if (!startDate || !endDate) return null

  // Produção = dia 1. Em D+9 → dia 10 (último dia). Em D+10 → maceração concluída.
  // "days_remaining" = quantos dias ainda restam do processo (não inclui o dia atual).
  const elapsed       = Math.max(0, dayDiff(today, startDate))
  const currentDay    = Math.min(macerationDays, elapsed + 1)
  const daysRemaining = Math.max(0, macerationDays - currentDay)
  const isReady       = elapsed >= macerationDays
  const progressPct   = Math.min(100, Math.max(0, Math.round((elapsed / macerationDays) * 100)))

  return {
    total_days: macerationDays,
    current_day: currentDay,
    days_remaining: daysRemaining,
    is_ready: isReady,
    progress_percentage: progressPct,
    maceration_start: batch.maceration_start,
    maceration_end: batch.maceration_end,
  }
}

// ─── GENERATE BATCH CODE ──────────────────────────────────────────────────────
// Formato: L_PPPPP_FFFFF_LLLL_YYYYMMDD_N  (N vem de getNextReducedLotNumber — nunca recalculado aqui)
// LLLL = laboratório = número do laboratório da 1ª essência do lote. 0000 = sem essência.
function generateBatchCode (product_id, formula_id, lab_number, production_date, N) {
  const paddedProject = String(product_id || 0).padStart(5, '0')
  const paddedFormula = String(formula_id || 0).padStart(5, '0')
  const paddedLab     = String(lab_number || 0).padStart(4, '0')
  const datePart = (production_date || hojeLocal()).replace(/-/g, '')
  return `L_${paddedProject}_${paddedFormula}_${paddedLab}_${datePart}_${N}`
}

// ─── NÚMERO DO LABORATÓRIO ────────────────────────────────────────────────────
// É o número do NOME do fornecedor ("Laboratório 4" → 4), não o id da linha em
// suppliers: os fornecedores que não são laboratório deslocam a numeração
// (Laboratório 4 = id 12). Sem número no nome, cai no id para não perder a
// referência.
function labNumberFromName (name, fallbackId = 0) {
  const m = String(name || '').match(/(\d+)(?!.*\d)/)
  return m ? parseInt(m[1], 10) : (parseInt(fallbackId) || 0)
}

async function getLabNumber (supplier_id) {
  const id = parseInt(supplier_id) || 0
  if (!id) return 0
  const sup = await db('suppliers').where({ id }).select('name').first()
  return labNumberFromName(sup?.name, id)
}

// ─── REDUCED LOT NUMBER ───────────────────────────────────────────────────────
async function getNextReducedLotNumber (product_id) {
  let query = db('batches')
  if (product_id) {
    query = query.where('product_id', product_id)
  } else {
    query = query.whereNull('product_id')
  }
  const { max } = await query.max('reduced_lot_number as max').first()
  return parseInt(max || 0) + 1
}

// ─── LIST BATCHES ─────────────────────────────────────────────────────────────
async function list(req, res) {
  try {
    const { formula_id, product_id, status, search } = req.query

    await tickAutoFinishMaceration()

    let query = db('batches as b')
      .join('formulas as f', 'f.id', 'b.formula_id')
      .leftJoin('products as p', 'p.id', 'b.product_id')
      .select(
        'b.*',
        'f.name as formula_name',
        'p.project_name',
        'p.commercial_name',
        'p.inspiration_brand',
        'p.inspiration_name'
      )
      // Desempate por id: só `production_date` deixa a ordem dos lotes do MESMO
      // dia indefinida (o Postgres devolve como quiser), e isso aparecia como
      // etiqueta "embaralhada" no Excel. Id crescente = ordem em que foi criado.
      .orderBy('b.production_date', 'desc')
      .orderBy('b.id', 'asc')

    // Filtros
    if (formula_id) {
      query = query.where('b.formula_id', parseInt(formula_id))
    }

    if (product_id) {
      query = query.where('b.product_id', parseInt(product_id))
    }

    if (status) {
      query = query.where('b.status', status)
    }

    if (search) {
      // Extrai o dígito de termos como "Lote 5" / "lote5" para casar com reduced_lot_number
      const numericTerm = String(search).replace(/[^0-9]/g, '')
      query = query.where(function() {
        this.where('b.batch_code', 'ilike', `%${search}%`)
          .orWhere('p.project_name', 'ilike', `%${search}%`)
          .orWhere('p.commercial_name', 'ilike', `%${search}%`)
          .orWhere('p.inspiration_brand', 'ilike', `%${search}%`)
          .orWhere('p.inspiration_name', 'ilike', `%${search}%`)
        if (numericTerm) {
          this.orWhere('b.reduced_lot_number', parseInt(numericTerm))
        }
      })
    }

    const batches = await query

    const macerationDays = parseInt(await getParam('maceration_days', 10))
    const today = todayLocal()

    const batchesWithMaceration = batches.map(batch => {
      const info = buildMacerationInfo(batch, macerationDays, today)
      if (info) batch.maceration_info = info
      return batch
    })

    res.json(batchesWithMaceration)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── GET ONE BATCH ────────────────────────────────────────────────────────────
async function getOne(req, res) {
  try {
    await tickAutoFinishMaceration()

    const batch = await db('batches as b')
      .join('formulas as f', 'f.id', 'b.formula_id')
      .leftJoin('products as p', 'p.id', 'b.product_id')
      .select(
        'b.*',
        'f.name as formula_name',
        'f.description as formula_description',
        'f.essence_percentage',
        'p.project_name',
        'p.commercial_name',
        'p.inspiration_brand',
        'p.inspiration_name'
      )
      .where('b.id', parseInt(req.params.id))
      .first()
    
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found' })
    }
    
    // Buscar movimentações do lote
    const movements = await db('batch_movements')
      .where('batch_id', batch.id)
      .orderBy('created_at', 'desc')
    
    // Buscar itens da fórmula usada
    const formulaItems = await db('formula_items as fi')
      .join('supplies as s', 's.id', 'fi.supply_id')
      .select(
        'fi.*',
        's.name as supply_name',
        's.type as supply_type',
        's.unit',
        's.unit_cost'
      )
      .where('fi.formula_id', batch.formula_id)
      .orderBy('fi.order_index', 'asc')
    
    // Calcular informações de maceração
    const macerationDays = parseInt(await getParam('maceration_days', 10))
    const today = todayLocal()
    const info = buildMacerationInfo(batch, macerationDays, today)
    if (info) batch.maceration_info = info
    
    // Buscar essências usadas no lote
    const batchEssences = await db('batch_essences as be')
      .join('supplies as s', 's.id', 'be.supply_id')
      .join('suppliers as sp', 'sp.id', 's.supplier_id')
      .select(
        'be.*',
        's.name as supply_name',
        's.unit_cost',
        's.batch as supply_batch',
        'sp.name as supplier_name'
      )
      .where('be.batch_id', batch.id)
      .orderBy('be.id', 'asc')

    batch.movements = movements
    batch.formula_items = formulaItems
    batch.batch_essences = batchEssences

    res.json(batch)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── CREATE BATCH ─────────────────────────────────────────────────────────────
async function create(req, res) {
  try {
    const {
      product_id,
      formula_id,
      batch_code: providedCode,
      production_date,
      quantity_ml: providedQty,
      chorinho_ml: providedChorinho = 0,
      essences = [],        // [{ supply_id, quantity, unit }]
      formulaItems = [],    // [{ supply_id, quantity, unit }] — álcool, água, etc.
      notes = '',
      start_maceration = true
    } = req.body

    const chorinho_ml = parseFloat(providedChorinho) || 0

    // Verificar projeto
    if (product_id) {
      const product = await db('products').where('id', parseInt(product_id)).first()
      if (!product) return res.status(400).json({ error: 'Product not found' })
    }

    // Verificar fórmula
    const formula = await db('formulas').where('id', parseInt(formula_id)).first()
    if (!formula) return res.status(400).json({ error: 'Formula not found' })
    if (!formula.validated) return res.status(400).json({ error: 'Formula must be validated before creating batch' })

    // Calcular volume total do lote a partir das essências (se informadas)
    let quantity_ml = parseFloat(providedQty) || 0
    if (!quantity_ml && essences.length > 0 && parseFloat(formula.essence_percentage) > 0) {
      const totalEssenceMl = essences.reduce((sum, e) => sum + parseFloat(e.quantity || 0), 0)
      quantity_ml = totalEssenceMl / (parseFloat(formula.essence_percentage) / 100)
    }

    if (quantity_ml <= 0) return res.status(400).json({ error: 'Quantity must be greater than 0' })

    // Gap #7: limite de chorinho baseado no parâmetro de tolerância
    const chorinhoPct = parseFloat(await getParam('chorinho_tolerance_pct', 5)) / 100
    const maxChorinho = quantity_ml * chorinhoPct
    if (chorinho_ml > maxChorinho) {
      return res.status(400).json({
        error: `Chorinho de ${chorinho_ml}ml excede o limite permitido de ${maxChorinho.toFixed(2)}ml (${(chorinhoPct * 100).toFixed(0)}% de ${quantity_ml}ml)`
      })
    }

    // Volume real = calculado + chorinho (sobra real da produção)
    const actual_ml = quantity_ml + chorinho_ml

    // Buscar itens da fórmula para calcular custo
    const costItems = await db('formula_items as fi')
      .join('supplies as s', 's.id', 'fi.supply_id')
      .select('fi.supply_id', 'fi.percentage', 's.unit_cost')
      .where('fi.formula_id', parseInt(formula_id))

    // Validar e calcular custo das essências (batch lookup)
    let essenceCost = 0
    let labNumber = 0   // laboratório = fornecedor da 1ª essência (para o código do lote)
    if (essences.length > 0) {
      const essenceIds = [...new Set(essences.map(e => parseInt(e.supply_id)))]
      const suppliesMap = await db('supplies as s')
        .leftJoin('suppliers as sup', 'sup.id', 's.supplier_id')
        .whereIn('s.id', essenceIds)
        .select('s.id', 's.name', 's.unit', 's.unit_cost', 's.quantity_available',
                's.is_open', 's.supplier_id', 'sup.name as supplier_name')
        .then(rows => Object.fromEntries(rows.map(r => [r.id, r])))

      // Lab = fornecedor da PRIMEIRA essência informada (a principal).
      const labSupply = suppliesMap[parseInt(essences[0].supply_id)]
      labNumber = labNumberFromName(labSupply?.supplier_name, labSupply?.supplier_id)

      // Agrupa total por supply_id — mesma essência duas vezes soma antes de validar
      const neededBySupply = {}
      for (const e of essences) {
        const id = parseInt(e.supply_id)
        neededBySupply[id] = (neededBySupply[id] || 0) + parseFloat(e.quantity || 0)
      }

      for (const [supplyIdStr, qtdTotal] of Object.entries(neededBySupply)) {
        const supply = suppliesMap[parseInt(supplyIdStr)]
        if (!supply) return res.status(400).json({ error: `Essência ID ${supplyIdStr} não encontrada` })
        if (!supply.is_open) return res.status(400).json({ error: `Essência "${supply.name}" está fechada e não pode ser usada em novos lotes` })

        const qtdDisponivel = parseFloat(supply.quantity_available || 0)
        if (qtdTotal > qtdDisponivel) {
          return res.status(400).json({
            error: `Estoque insuficiente para "${supply.name}": disponível ${qtdDisponivel}${supply.unit}, solicitado ${qtdTotal}${supply.unit}`
          })
        }
        essenceCost += parseFloat(supply.unit_cost || 0) * qtdTotal
      }
    }

    // Custo dos demais insumos
    const insumosCost = costItems.reduce((sum, item) => {
      const itemQty = (quantity_ml * parseFloat(item.percentage)) / 100
      return sum + (parseFloat(item.unit_cost) * itemQty)
    }, 0)

    const totalCost = essenceCost + insumosCost
    const costPerMl = actual_ml > 0 ? totalCost / actual_ml : 0

    // Lote reduzido e código — N calculado uma vez, usado em ambos
    const reduced_lot_number = await getNextReducedLotNumber(product_id ? parseInt(product_id) : null)
    const batch_code = providedCode?.trim() || generateBatchCode(
      product_id ? parseInt(product_id) : 0,
      parseInt(formula_id),
      labNumber,
      production_date,
      reduced_lot_number
    )

    // Datas de maceração, em dias de calendário: as colunas são `date`, e
    // `new Date('2026-11-28')` virava meia-noite UTC — somar milissegundos nisso
    // e deixar o Postgres converter pelo fuso da sessão é o caminho para a data
    // de liberação sair um dia torta.
    const macerationDays = parseInt(await getParam('maceration_days', 10))
    const macerationStart = start_maceration ? diaDe(production_date) : null
    const macerationEnd = start_maceration
      ? somaDias(macerationStart, macerationDays)
      : null

    const result = await db.transaction(async (trx) => {
      const [batch] = await trx('batches').insert({
        product_id: product_id ? parseInt(product_id) : null,
        formula_id: parseInt(formula_id),
        batch_code,
        production_date,
        quantity_ml:   actual_ml,
        remaining_ml:  actual_ml,
        chorinho_ml,
        total_cost:    totalCost,
        cost_per_ml:   costPerMl,
        reduced_lot_number,
        status: start_maceration ? 'Em maceração' : 'Pronto para envase',
        maceration_start: macerationStart,
        maceration_end:   macerationEnd,
        notes,
        active: true
      }).returning('*')

      // Registrar movimentação de produção
      await trx('batch_movements').insert({
        batch_id: batch.id,
        movement_type: 'production',
        quantity_ml:  actual_ml,
        previous_ml:  0,
        current_ml:   actual_ml,
        notes: chorinho_ml > 0
          ? `Produção inicial do lote ${batch_code} (inclui ${chorinho_ml}ml de chorinho)`
          : `Produção inicial do lote ${batch_code}`,
        operator: 'system'
      })

      // Registrar essências usadas e decrementar estoque
      if (essences.length > 0) {
        const essenceRows = essences.map(e => ({
          batch_id:         batch.id,
          supply_id:        parseInt(e.supply_id),
          quantity:         parseFloat(e.quantity),
          unit:             e.unit || 'ml',
          essence_code:     e.essence_code     || null,
          supplier_lot_ref: e.supplier_lot_ref || null,
        }))
        await trx('batch_essences').insert(essenceRows)

        // Decrementar e auto-fechar em um único UPDATE atômico
        for (const e of essences) {
          await trx.raw(
            `UPDATE supplies
             SET quantity_available = GREATEST(0, quantity_available - ?),
                 is_open = CASE WHEN GREATEST(0, quantity_available - ?) <= 0 THEN false ELSE is_open END
             WHERE id = ?`,
            [parseFloat(e.quantity), parseFloat(e.quantity), parseInt(e.supply_id)]
          )
        }
      }

      // Registrar insumos de fórmula (álcool, água, etc.) e decrementar estoque
      const validFormulaItems = (Array.isArray(formulaItems) ? formulaItems : [])
        .filter(fi => fi.supply_id && parseFloat(fi.quantity) > 0)
      if (validFormulaItems.length > 0) {
        await trx('batch_formula_items').insert(validFormulaItems.map(fi => ({
          batch_id:  batch.id,
          supply_id: parseInt(fi.supply_id),
          quantity:  parseFloat(fi.quantity),
          unit:      fi.unit || 'ml',
        })))
        for (const fi of validFormulaItems) {
          await trx.raw(
            `UPDATE supplies
             SET quantity_available = GREATEST(0, quantity_available - ?),
                 is_open = CASE WHEN GREATEST(0, quantity_available - ?) <= 0 THEN false ELSE is_open END
             WHERE id = ?`,
            [parseFloat(fi.quantity), parseFloat(fi.quantity), parseInt(fi.supply_id)]
          )
        }
      }

      return batch
    })

    await ActivityLogger.logCreate('batch', result.id, batch_code, result)
    res.status(201).json(result)
  } catch (error) {
    if (error.code === '23505') {
      res.status(400).json({ error: 'Batch code already exists' })
    } else {
      res.status(400).json({ error: error.message })
    }
  }
}

// ─── UPDATE BATCH ─────────────────────────────────────────────────────────────
async function update(req, res) {
  try {
    const batch = await db('batches').where('id', parseInt(req.params.id)).first()
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found' })
    }
    
    const updateData = { ...req.body }
    updateData.updated_at = db.fn.now()

    // Se chorinho_ml mudou, ajusta remaining_ml pelo delta
    if (updateData.chorinho_ml !== undefined) {
      const oldChorinho = parseFloat(batch.chorinho_ml || 0)
      const newChorinho = parseFloat(updateData.chorinho_ml || 0)
      const delta = newChorinho - oldChorinho
      if (delta !== 0) {
        updateData.quantity_ml  = parseFloat(batch.quantity_ml)  + delta
        updateData.remaining_ml = Math.max(0, parseFloat(batch.remaining_ml) + delta)
      }
    }

    // Se mudando status para "Pronto para envase", verificar maceração.
    // Conta em DIAS de calendário: `maceration_end` é coluna `date`, e comparar
    // um dia com o instante `new Date()` liberava o lote ~3h antes depois das
    // 21h de Brasília (o container roda em UTC).
    if (updateData.status === 'Pronto para envase' && batch.maceration_end) {
      const faltam = diffDias(hojeLocal(), diaDe(batch.maceration_end))

      if (faltam > 0) {
        return res.status(400).json({
          error: `Batch still in maceration. ${faltam} days remaining.`
        })
      }
    }
    
    const [updated] = await db('batches')
      .where('id', parseInt(req.params.id))
      .update(updateData)
      .returning('*')
    
    res.json(updated)
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
}

// ─── DELETE BATCH ─────────────────────────────────────────────────────────────
async function remove(req, res) {
  try {
    const id = parseInt(req.params.id)
    const batch = await db('batches').where('id', id).first()
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found' })
    }

    const bottlingBatches = await db('bottling_batches').where({ batch_id: id }).count('* as total').first()
    if (parseInt(bottlingBatches.total) > 0) {
      return res.status(409).json({ error: 'Lote não pode ser excluído pois foi utilizado em envase(s).' })
    }

    const transfers = await db('batch_transfers')
      .where('source_batch_id', id).orWhere('destination_batch_id', id)
      .count('* as total').first()
    if (parseInt(transfers.total) > 0) {
      return res.status(409).json({ error: 'Lote não pode ser excluído pois possui transferências registradas.' })
    }

    const bottlingOrders = await db('bottling_orders').where({ batch_id: id }).count('* as total').first()
    if (parseInt(bottlingOrders.total) > 0) {
      return res.status(409).json({ error: 'Lote não pode ser excluído pois está vinculado a ordens de envase.' })
    }

    // Restaurar estoque das essências E dos insumos de fórmula (álcool, água, etc.)
    // usados neste lote — espelha o consumo do create (batch_essences + batch_formula_items).
    const batchEssences = await db('batch_essences').where({ batch_id: id }).select('supply_id', 'quantity')
    const batchFormulaItems = await db('batch_formula_items').where({ batch_id: id }).select('supply_id', 'quantity')

    await db.transaction(async trx => {
      const restoreSupply = async (supply_id, quantity) => {
        await trx.raw(
          'UPDATE supplies SET quantity_available = quantity_available + ?, is_open = true WHERE id = ?',
          [parseFloat(quantity), parseInt(supply_id)]
        )
      }
      for (const be of batchEssences) await restoreSupply(be.supply_id, be.quantity)
      for (const fi of batchFormulaItems) await restoreSupply(fi.supply_id, fi.quantity)
      await trx('batches').where('id', id).del()
    })

    res.json({ message: 'Batch deleted successfully' })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── BATCH STATS ──────────────────────────────────────────────────────────────
async function stats(req, res) {
  try {
    // `.first()` devolve um OBJETO, nao um array — destructuring de array aqui da
    // "(intermediate value) is not iterable" e derruba o endpoint com 500.
    const totals = await db('batches')
      .count('* as total_batches')
      .sum('quantity_ml as total_produced_ml')
      .sum('remaining_ml as total_remaining_ml')
      .sum('total_cost as total_production_cost')
      .first()
    
    const statusStats = await db('batches')
      .select('status')
      .count('* as count')
      .sum('remaining_ml as remaining_ml')
      .where('active', true)
      .groupBy('status')
    
    // Lotes prontos para envase (maceração concluída)
    const readyBatches = await db('batches')
      .where('status', 'Em maceração')
      .where('maceration_end', '<=', db.fn.now())
      .count('* as count')
      .first()
    
    res.json({
      total_batches: parseInt(totals.total_batches || 0),
      total_produced_ml: parseFloat(totals.total_produced_ml || 0),
      total_remaining_ml: parseFloat(totals.total_remaining_ml || 0),
      total_production_cost: parseFloat(totals.total_production_cost || 0),
      average_cost_per_ml: totals.total_produced_ml > 0 ? 
        parseFloat(totals.total_production_cost) / parseFloat(totals.total_produced_ml) : 0,
      by_status: statusStats,
      ready_for_bottling: parseInt(readyBatches.count || 0)
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── START MACERATION ────────────────────────────────────────────────────────
async function startMaceration(req, res) {
  try {
    const batch = await db('batches').where('id', parseInt(req.params.id)).first()
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found' })
    }
    
    if (batch.maceration_start) {
      return res.status(400).json({ error: 'Maceration already started' })
    }
    
    const macerationDays = parseInt(await getParam('maceration_days', 10))
    // `maceration_start`/`maceration_end` são colunas `date`: gravar o INSTANTE
    // `new Date()` fazia o Postgres converter pelo fuso da sessão (UTC), então
    // iniciar maceração depois das 21h de Brasília datava o início — e a data de
    // liberação — um dia à frente.
    const macerationStart = hojeLocal()
    const macerationEnd = somaDias(macerationStart, macerationDays)
    
    const [updated] = await db('batches')
      .where('id', parseInt(req.params.id))
      .update({
        status: 'Em maceração',
        maceration_start: macerationStart,
        maceration_end: macerationEnd,
        updated_at: db.fn.now()
      })
      .returning('*')

    // NÃO gravamos batch_movement de maceração: seria quantity_ml=0, que viola o
    // CHECK (quantity_ml <> 0) e estourava o insert (a maceração não altera saldo).
    // A linha do tempo da maceração já vive em batches.maceration_start/maceration_end.

    // Log da maceração (activity_logs)
    await ActivityLogger.logMacerationStart(batch.id, batch.batch_code, macerationStart, macerationEnd)
    
    res.json(updated)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── FORMULA INFO (essence % + itens para pre-fill no lote) ──────────────────
async function formulaInfo (req, res) {
  try {
    const formula_id = parseInt(req.params.formula_id)
    const formula = await db('formulas as f')
      .leftJoin('products as p', 'p.id', 'f.product_id')
      .select('f.id', 'f.name', 'f.essence_percentage', 'p.project_name', 'p.commercial_name')
      .where('f.id', formula_id)
      .first()

    if (!formula) return res.status(404).json({ error: 'Formula not found' })

    const items = await db('formula_items as fi')
      .join('supplies as s', 's.id', 'fi.supply_id')
      .join('suppliers as sp', 'sp.id', 's.supplier_id')
      .select(
        'fi.supply_id',
        'fi.percentage',
        's.name as supply_name',
        's.type as supply_type',
        's.unit',
        's.unit_cost',
        'sp.id as supplier_id',
        'sp.name as supplier_name'
      )
      .where('fi.formula_id', formula_id)
      .orderBy('fi.order_index', 'asc')

    res.json({ ...formula, items })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
}

// ─── MERGE BATCHES ────────────────────────────────────────────────────────────
async function mergeBatches (req, res) {
  try {
    const { formula_id, batch_ids, notes = '' } = req.body

    if (!Array.isArray(batch_ids) || batch_ids.length < 2) {
      return res.status(400).json({ error: 'Selecione ao menos 2 lotes para unificar' })
    }

    const batches = await db('batches').whereIn('id', batch_ids)

    if (batches.length !== batch_ids.length) {
      return res.status(400).json({ error: 'Um ou mais lotes não encontrados' })
    }

    for (const b of batches) {
      if (parseInt(b.formula_id) !== parseInt(formula_id)) {
        return res.status(400).json({ error: 'Todos os lotes devem pertencer à mesma fórmula' })
      }
      if (b.status === 'Finalizado') {
        return res.status(400).json({ error: `Lote ${b.batch_code} já está finalizado` })
      }
    }

    const totalMl = batches.reduce((sum, b) => sum + parseFloat(b.remaining_ml), 0)

    const formulaItems = await db('formula_items as fi')
      .join('supplies as s', 's.id', 'fi.supply_id')
      .select('fi.percentage', 's.unit_cost')
      .where('fi.formula_id', parseInt(formula_id))

    const totalCost = formulaItems.reduce((sum, item) => {
      const perMl = (parseFloat(item.unit_cost) * parseFloat(item.percentage)) / 100
      return sum + perMl * totalMl
    }, 0)

    const costPerMl = totalMl > 0 ? totalCost / totalMl : 0
    const today = hojeLocal()
    // Herdar product_id do primeiro lote (todos devem ser do mesmo produto)
    const mergedProductId = batches[0].product_id || null
    const reduced_lot_number = await getNextReducedLotNumber(mergedProductId)
    // generateBatchCode(product_id, formula_id, lab_id, production_date, N) — faltava
    // o lab_id, então production_date recebia o N (número) e .replace() dava 500.
    const batch_code = generateBatchCode(mergedProductId || 0, parseInt(formula_id), 0, today, reduced_lot_number)

    const result = await db.transaction(async (trx) => {
      const [newBatch] = await trx('batches').insert({
        formula_id: parseInt(formula_id),
        product_id: mergedProductId,
        batch_code,
        reduced_lot_number,
        production_date: today,
        quantity_ml: totalMl,
        remaining_ml: totalMl,
        total_cost: totalCost,
        cost_per_ml: costPerMl,
        status: 'Pronto para envase',
        notes: notes || `Unificação: ${batches.map(b => b.batch_code).join(', ')}`,
        active: true
      }).returning('*')

      await trx('batch_movements').insert({
        batch_id: newBatch.id,
        movement_type: 'production',
        quantity_ml: totalMl,
        previous_ml: 0,
        current_ml: totalMl,
        notes: `Criado por unificação de: ${batches.map(b => b.batch_code).join(', ')}`,
        operator: 'system'
      })

      // Lotes de origem: zeram o saldo (o líquido migrou para o lote unificado) e
      // registram a saída — antes só viravam 'Finalizado' mantendo remaining_ml
      // "fantasma" (SUM(remaining_ml) contava em dobro e a trilha ficava incompleta).
      for (const sb of batches) {
        const prev = parseFloat(sb.remaining_ml)
        await trx('batches').where('id', sb.id).update({
          remaining_ml: 0,
          status: 'Finalizado',
          updated_at: trx.fn.now()
        })
        if (prev > 0) {
          await trx('batch_movements').insert({
            batch_id: sb.id,
            movement_type: 'transfer_out',
            quantity_ml: -prev,
            previous_ml: prev,
            current_ml: 0,
            reference_id: newBatch.id,
            reference_type: 'batch_merge',
            notes: `Unificado no lote ${newBatch.batch_code}`,
            operator: 'system'
          })
        }
      }

      return newBatch
    })

    res.status(201).json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
}

async function nextCode (req, res) {
  try {
    const { product_id, formula_id, production_date, supplier_id } = req.query
    const reduced_lot_number = await getNextReducedLotNumber(product_id ? parseInt(product_id) : null)
    const lab_number = await getLabNumber(supplier_id)
    const code = generateBatchCode(
      product_id ? parseInt(product_id) : 0,
      formula_id ? parseInt(formula_id) : 0,
      lab_number,
      production_date || null,
      reduced_lot_number
    )
    res.json({ batch_code: code, reduced_lot_number, lab_number })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
}

// ─── STOCK SUMMARY (saldo real por produto) ───────────────────────────────────
async function stockSummary (req, res) {
  try {
    // Garante que lotes que já terminaram maceração tenham flipado pra "Pronto para envase".
    await tickAutoFinishMaceration()

    // ml disponível em lotes ativos por produto, separando "pronto" de "macerando".
    // earliest_maceration_end = MIN(maceration_end) entre lotes ainda em maceração (com saldo).
    const batchStock = await db('batches as b')
      .leftJoin('products as p', 'p.id', 'b.product_id')
      .select(
        'b.product_id',
        'p.project_name',
        'p.commercial_name',
        db.raw(`COALESCE(SUM(CASE WHEN b.status = 'Em maceração' THEN b.remaining_ml ELSE 0 END), 0) as macerating_ml`),
        db.raw(`COALESCE(SUM(CASE WHEN b.status <> 'Em maceração' THEN b.remaining_ml ELSE 0 END), 0) as ready_ml`),
        db.raw('COALESCE(SUM(b.remaining_ml), 0) as total_ml'),
        db.raw(`MIN(CASE WHEN b.status = 'Em maceração' AND b.remaining_ml > 0 THEN b.maceration_end ELSE NULL END) as earliest_maceration_end`)
      )
      .whereNot('b.status', 'Finalizado')
      .whereNotNull('b.product_id')
      .groupBy('b.product_id', 'p.project_name', 'p.commercial_name')

    // ml comprometido = quantidade ainda não coberta por envase vinculado × volume
    // Uma vez que o item tem todos os envases vinculados, sai do comprometido.
    const ACTIVE_STATUSES = ['Pending', 'Confirmed', 'In Production', 'Ready']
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
      .select(
        'oi.product_id',
        db.raw('COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oib_sum.total_linked, 0)) * oi.volume_ml), 0) as committed_ml')
      )
      .whereIn('o.status', ACTIVE_STATUSES)
      .whereNotNull('oi.product_id')
      .groupBy('oi.product_id')

    const committedMap = {}
    committed.forEach(r => { committedMap[r.product_id] = parseFloat(r.committed_ml || 0) })

    // Produto acabado (envases prontos) por produto: se já há envase pronto, aquela
    // demanda NÃO precisa de líquido de lote → abate do comprometido. Chave de
    // junção: bottlings.product_ref = products.sku (type 'normal', ativo, com saldo).
    const finished = await db('products as p')
      .join('bottlings as b', 'b.product_ref', 'p.sku')
      .where('b.type', 'normal')
      .where('b.active', true)
      .where('b.quantity_available', '>', 0)
      .whereNotNull('p.sku')
      .where('p.sku', '<>', '')
      .groupBy('p.id', 'p.project_name', 'p.commercial_name')
      .select(
        'p.id as product_id', 'p.project_name', 'p.commercial_name',
        db.raw('COALESCE(SUM(b.quantity_available), 0) as finished_units'),
        db.raw('COALESCE(SUM(b.quantity_available * b.volume_ml), 0) as finished_ml')
      )
    const finishedMap = {}
    finished.forEach(r => {
      finishedMap[r.product_id] = {
        units: parseInt(r.finished_units) || 0,
        ml:    parseFloat(r.finished_ml) || 0,
        project_name: r.project_name,
        commercial_name: r.commercial_name,
      }
    })

    const today = todayLocal()

    // Nomes por produto (lote tem prioridade; produto acabado preenche os sem lote).
    const batchMap = {}
    batchStock.forEach(r => { batchMap[r.product_id] = r })

    // União de produtos: com lote, com comprometido e com produto acabado —
    // assim o produto acabado aparece mesmo sem lote ativo.
    const productIds = new Set([
      ...batchStock.map(r => r.product_id),
      ...Object.keys(committedMap).map(Number),
      ...Object.keys(finishedMap).map(Number),
    ])

    const summary = [...productIds].map(product_id => {
      const row = batchMap[product_id] || {}
      const fin = finishedMap[product_id] || { units: 0, ml: 0 }
      const total_ml      = parseFloat(row.total_ml      || 0)
      const ready_ml      = parseFloat(row.ready_ml      || 0)
      const macerating_ml = parseFloat(row.macerating_ml || 0)
      const committed_raw = committedMap[product_id] || 0
      // Produto acabado cobre parte da demanda → não conta como comprometido de lote.
      const committed_ml  = Math.max(0, committed_raw - fin.ml)

      let earliest_maceration_end = null
      let days_until_ready = null
      const end = parseLocalDate(row.earliest_maceration_end)
      if (end) {
        const y = end.getFullYear()
        const m = String(end.getMonth() + 1).padStart(2, '0')
        const d = String(end.getDate()).padStart(2, '0')
        earliest_maceration_end = `${y}-${m}-${d}`
        days_until_ready = Math.max(0, dayDiff(end, today))
      }

      return {
        product_id,
        project_name:    row.project_name    || fin.project_name    || null,
        commercial_name: row.commercial_name || fin.commercial_name || null,
        total_ml,
        ready_ml,
        macerating_ml,
        committed_ml,               // já descontado do produto acabado
        committed_raw,              // comprometido bruto (antes do abate), p/ transparência
        finished_units: fin.units,  // envases prontos (produto acabado)
        finished_ml:    fin.ml,
        // Disponível só conta o que está pronto para envase
        available_ml: Math.max(0, ready_ml - committed_ml),
        // Data prevista de liberação do lote em maceração mais próximo (null se não há).
        earliest_maceration_end,
        days_until_ready,
      }
    })

    res.json(summary)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
}

module.exports = {
  list,
  getOne,
  create,
  update,
  remove,
  stats,
  startMaceration,
  canBeBottled,
  updateMacerationStatus,
  formulaInfo,
  mergeBatches,
  nextCode,
  stockSummary,
  adjustStock,
}

// ─── AJUSTE MANUAL DE ESTOQUE DO LOTE ─────────────────────────────────────────
// Corrige o remaining_ml de um lote diretamente (ex.: envase lançado no lote
// errado que já não é mais recuperável pelo vínculo). Grava um batch_movement de
// 'adjustment' com o motivo. Respeita as constraints do banco (0 <= remaining <=
// quantity_ml). Permissão de acesso fica para uma fase posterior.
async function adjustStock (req, res) {
  try {
    const batchId = parseInt(req.params.id)
    const newRemaining = parseFloat(req.body.remaining_ml)
    const reason = (req.body.reason || '').trim()

    if (isNaN(newRemaining) || newRemaining < 0) {
      return res.status(400).json({ error: 'remaining_ml inválido (precisa ser um número >= 0).' })
    }
    if (!reason) {
      return res.status(400).json({ error: 'Informe o motivo do ajuste.' })
    }

    const result = await db.transaction(async (trx) => {
      const batch = await trx('batches').where('id', batchId).first()
      if (!batch) { const e = new Error('Lote não encontrado'); e.status = 404; throw e }

      const qtyMl = parseFloat(batch.quantity_ml)
      if (newRemaining > qtyMl) {
        const e = new Error(
          `O saldo não pode exceder o volume produzido do lote (${qtyMl.toFixed(2)}ml). ` +
          `Se o volume produzido está errado, corrija o lote antes.`
        )
        e.status = 400; throw e
      }

      const prev = parseFloat(batch.remaining_ml)
      const delta = newRemaining - prev
      if (delta === 0) {
        return batch // nada a fazer (movimentação exige quantity_ml != 0)
      }

      let status = batch.status
      if (newRemaining <= 0 && batch.status !== 'Em maceração') status = 'Finalizado'
      else if (newRemaining > 0 && batch.status === 'Finalizado') status = 'Pronto para envase'

      const [updated] = await trx('batches').where('id', batchId).update({
        remaining_ml: newRemaining,
        status,
        updated_at: trx.fn.now()
      }).returning('*')

      await trx('batch_movements').insert({
        batch_id: batchId,
        movement_type: 'adjustment',
        quantity_ml: delta,
        previous_ml: prev,
        current_ml: newRemaining,
        reference_id: null,
        reference_type: 'manual',
        notes: `Ajuste manual de estoque: ${reason}`,
        operator: (req.user && (req.user.name || req.user.username)) || 'user'
      })

      return updated
    })

    res.json(result)
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message })
  }
}


// ─── CHECK IF BATCH CAN BE BOTTLED ───────────────────────────────────────────
async function canBeBottled(req, res) {
  try {
    const batch = await db('batches').where('id', parseInt(req.params.id)).first()
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found' })
    }
    
    const result = {
      batch_id: batch.id,
      batch_code: batch.batch_code,
      can_bottle: false,
      reason: null,
      maceration_info: null
    }
    
    // Verificar se está em maceração
    if (batch.status === 'Em maceração' && batch.maceration_end) {
      // Tudo em dias de calendário — ver comentário na guarda do update.
      const hoje = hojeLocal()
      const fim = diaDe(batch.maceration_end)
      const faltam = diffDias(hoje, fim)

      if (faltam > 0) {
        const inicio = diaDe(batch.maceration_start)
        const totalDias = inicio ? diffDias(inicio, fim) : null
        const decorridos = inicio ? diffDias(inicio, hoje) : null

        result.can_bottle = false
        result.reason = 'maceration_not_complete'
        result.maceration_info = {
          status: 'in_progress',
          start_date: batch.maceration_start,
          end_date: batch.maceration_end,
          days_remaining: faltam,
          // `maceration_end` é dia, não hora: as "horas restantes" são os dias
          // que faltam, não uma precisão que o dado não tem.
          hours_remaining: faltam * 24,
          progress_percentage: totalDias > 0
            ? Math.min(100, Math.max(0, Math.round((decorridos / totalDias) * 100)))
            : 0,
          message: `Lote ainda em maceração. Faltam ${faltam} dia(s) para liberação.`
        }

        return res.json(result)
      } else {
        // Maceração completa, mas status não atualizado
        result.maceration_info = {
          status: 'complete',
          start_date: batch.maceration_start,
          end_date: batch.maceration_end,
          days_remaining: 0,
          hours_remaining: 0,
          progress_percentage: 100,
          message: 'Maceração completa! Lote pronto para envase.'
        }
      }
    }
    
    // Verificar status
    if (batch.status !== 'Pronto para envase' && batch.status !== 'Em maceração') {
      result.can_bottle = false
      result.reason = 'invalid_status'
      result.message = `Lote com status inválido: ${batch.status}`
      return res.json(result)
    }
    
    // Verificar se tem ML disponível
    if (parseFloat(batch.remaining_ml) <= 0) {
      result.can_bottle = false
      result.reason = 'no_ml_available'
      result.message = 'Lote sem ML disponível'
      return res.json(result)
    }
    
    // Tudo OK!
    result.can_bottle = true
    result.remaining_ml = parseFloat(batch.remaining_ml)
    result.message = 'Lote disponível para envase'
    
    res.json(result)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

// ─── UPDATE MACERATION STATUS (CRON JOB) ─────────────────────────────────────
async function updateMacerationStatus(req, res) {
  try {
    // Buscar lotes em maceração que já passaram da data de liberação
    const readyBatches = await db('batches')
      .where('status', 'Em maceração')
      .where('maceration_end', '<=', db.fn.now())
    
    let updated = 0
    
    for (const batch of readyBatches) {
      await db('batches')
        .where('id', batch.id)
        .update({
          status: 'Pronto para envase',
          updated_at: db.fn.now()
        })
      
      // Registrar movimentação
      await db('batch_movements').insert({
        batch_id: batch.id,
        movement_type: 'maceration_complete',
        quantity_ml: 0,
        previous_ml: parseFloat(batch.remaining_ml),
        current_ml: parseFloat(batch.remaining_ml),
        notes: 'Maceração concluída automaticamente',
        operator: 'system'
      })
      
      updated++
    }
    
    res.json({
      message: `${updated} lote(s) atualizado(s) para "Pronto para envase"`,
      updated_count: updated,
      updated_batches: readyBatches.map(b => ({
        id: b.id,
        batch_code: b.batch_code,
        maceration_end: b.maceration_end
      }))
    })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}
