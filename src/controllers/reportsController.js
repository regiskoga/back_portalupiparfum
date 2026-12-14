const { db } = require('../models/db')
const { parseEssenceName, essenceKeyFromName } = require('../services/essenceName')
const { BUSINESS_TZ } = require('../utils/localDate')

// Venda de fato = do Confirmado em diante. Pendente é pré-pedido que ainda pode
// não virar venda; Cancelado, Abandonado e Perdido não são venda.
const SOLD_STATUSES = ['Confirmed', 'In Production', 'Ready', 'Shipped', 'Delivered']

// Volumes que ganham coluna própria no ranking; o resto soma em "outros".
const VOLUME_COLUMNS = [15, 30, 50, 100]

// Arredonda antes de sair do backend: somar centavos em ponto flutuante produz
// 12662.799999999967 e -0.00, que a tela exibiria cru.
const money = v => Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100

const norm = s => (s == null ? '' : String(s))
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

// Dia do negócio de uma coluna timestamptz, em SQL. Comparar `created_at` com
// '2026-12-01' / '2026-12-31 23:59:59' usava o fuso da sessão do Postgres (UTC):
// pedido das 21h às 23h59 de Brasília caía no dia — e no MÊS — seguinte.
//
// Exceção: a importação por planilha gravou só o DIA (meia-noite UTC cravada).
// Converter isso para Brasília jogaria os pedidos antigos para a véspera, então
// meia-noite UTC exata é lida como o próprio dia (mesma regra do diaLocalDe do
// front). `col` é sempre um nome de coluna fixo do código, nunca entrada.
function diaNegocioSql (col) {
  return `(CASE WHEN (${col} AT TIME ZONE 'UTC')::time = '00:00:00'
                THEN (${col} AT TIME ZONE 'UTC')::date
                ELSE (${col} AT TIME ZONE ?)::date END)`
}

function periodFilter (query, col, { start, end }) {
  if (start) query = query.whereRaw(`${diaNegocioSql(col)} >= ?::date`, [BUSINESS_TZ, start])
  if (end)   query = query.whereRaw(`${diaNegocioSql(col)} <= ?::date`, [BUSINESS_TZ, end])
  return query
}

// Pedidos antigos (importados por planilha) contam por padrão — é o motivo de
// carregar o histórico. `include_legacy=false` isola o que foi vendido desde que
// o sistema entrou no ar.
function legacyFilter (query, col, includeLegacy) {
  return includeLegacy ? query : query.where(col, false)
}

const wantsLegacy = q => String(q.include_legacy ?? 'true') !== 'false'

// ─── ESSÊNCIA DO PROJETO ──────────────────────────────────────────────────────
// Três fontes, nesta ordem de prioridade:
//   'vinculo'    → o usuário vinculou a essência ao projeto (product_essences)
//   'lote'       → essências realmente consumidas em lotes daquele projeto
//   'inspiracao' → nome da essência casa com a inspiração do projeto (estimativa)
// A origem viaja junto com o número para a tela poder marcar o que é estimativa.
async function buildEssenceIndex () {
  const essencias = await db('supplies as s')
    .leftJoin('suppliers as sup', 'sup.id', 's.supplier_id')
    .where('s.type', 'Essence')
    .select('s.id', 's.name', 's.quantity_available', 's.supplier_id', 'sup.name as supplier_name')
  const essenciaPorId = new Map(essencias.map(e => [e.id, e]))

  // Saldo das compras casadas, quebrado por laboratório (fornecedor da compra).
  // Pedido do Rafael (12/09): "quantas essências tem (em ml) e de quais
  // laboratórios". Mesmas compras que somam o essence_ml — a soma das linhas
  // bate com o total.
  const porLaboratorio = rows => {
    const m = new Map()
    for (const e of rows) {
      const k = e.supplier_id || 0
      const cur = m.get(k) || { supplier_id: e.supplier_id || null, lab: e.supplier_name || 'Fornecedor não informado', ml: 0, compras: 0 }
      cur.ml += parseFloat(e.quantity_available || 0)
      cur.compras += 1
      m.set(k, cur)
    }
    return [...m.values()]
      .map(r => ({ ...r, ml: Math.round(r.ml * 100) / 100 }))
      .sort((a, b) => b.ml - a.ml || a.lab.localeCompare(b.lab, 'pt-BR'))
  }

  const porMarcaNome = new Map()
  const porNome      = new Map()
  for (const e of essencias) {
    const { brand, essence } = parseEssenceName(e.name)
    if (!essence) continue
    const push = (map, key) => {
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(e)
    }
    if (brand) push(porMarcaNome, `${norm(brand)}|${norm(essence)}`)
    push(porNome, norm(essence))
  }

  // Vínculo EXPLÍCITO (`product_essences`): o que o usuário afirmou na tela de
  // Estoque de Essências. É a fonte mais forte, à frente do histórico de lote:
  //   1. a chave é a IDENTIDADE da essência (marca+essência), então soma TODAS as
  //      compras dela; 'lote' só conta os supply_id que já entraram em lote e
  //      passa a subnotificar assim que chega uma recompra (em produção são 518
  //      compras para 415 essências distintas);
  //   2. pega o que a heurística de inspiração erra por grafia — "Narciso
  //      Rodrigues" (essência) × "Narciso Rodriguez" (inspiração) é um 'z' de
  //      diferença, e o palpite devolvia nada. Foi esse o caso relatado.
  // A chave vem pronta do banco; casa string com string, sem refazer normalização.
  const porChave = new Map()
  for (const e of essencias) {
    const k = essenceKeyFromName(e.name)
    if (!porChave.has(k)) porChave.set(k, [])
    porChave.get(k).push(e)
  }
  const vinculos = await db('product_essences').select('product_id', 'essence_key')
  const chavesPorProduto = new Map()
  for (const v of vinculos) {
    if (!chavesPorProduto.has(v.product_id)) chavesPorProduto.set(v.product_id, [])
    chavesPorProduto.get(v.product_id).push(v.essence_key)
  }

  // Vínculo por consumo: supply_ids que já entraram em lote de cada produto
  const usadas = await db('batch_essences as be')
    .join('batches as b', 'b.id', 'be.batch_id')
    .whereNotNull('b.product_id')
    .groupBy('b.product_id', 'be.supply_id')
    .select('b.product_id', 'be.supply_id')

  const porProduto = new Map()
  for (const r of usadas) {
    if (!porProduto.has(r.product_id)) porProduto.set(r.product_id, [])
    porProduto.get(r.product_id).push(r.supply_id)
  }
  const saldo = Object.fromEntries(essencias.map(e => [e.id, parseFloat(e.quantity_available || 0)]))

  // Quanto de essência o projeto gasta POR LOTE, na média do que ele já produziu.
  // É o divisor de "com esse saldo dá pra fazer mais N lotes" — a pergunta que o
  // relatório precisa responder (produzir ou comprar). Só existe para projeto que
  // já teve lote com essência; sem histórico não há régua e o N fica null.
  const consumo = await db('batch_essences as be')
    .join('batches as b', 'b.id', 'be.batch_id')
    .whereNotNull('b.product_id')
    .groupBy('b.product_id')
    .select('b.product_id')
    .sum('be.quantity as ml_total')
    .countDistinct('b.id as lotes')

  // Fallback: a maioria dos lotes foi carregada na importação SEM essência
  // registrada (só 9 dos 143 projetos vendidos têm histórico em batch_essences),
  // então o consumo real cobre quase ninguém. Quando não há histórico, estima
  // pela fórmula: volume médio do lote × % de essência.
  const previsto = await db('batches as b')
    .join('formulas as f', 'f.id', 'b.formula_id')
    .whereNotNull('b.product_id')
    .where('f.essence_percentage', '>', 0)
    .where('b.quantity_ml', '>', 0)
    .groupBy('b.product_id')
    .select('b.product_id')
    .select(db.raw('AVG(b.quantity_ml * f.essence_percentage / 100.0) AS ml_lote'))

  const mlPorLote = new Map()
  for (const r of previsto) {
    const ml = parseFloat(r.ml_lote || 0)
    if (ml > 0) mlPorLote.set(r.product_id, { ml, base: 'formula' })
  }
  // Consumo real ganha do previsto onde existir.
  for (const r of consumo) {
    const lotes = parseInt(r.lotes || 0)
    const total = parseFloat(r.ml_total || 0)
    if (lotes > 0 && total > 0) mlPorLote.set(r.product_id, { ml: total / lotes, base: 'consumo' })
  }

  return function essenceFor (product) {
    const regua = mlPorLote.get(product.id) || null
    const base = {
      essence_ml_batch:  regua ? regua.ml : null,
      essence_batch_base: regua ? regua.base : null,
    }
    const lotesPossiveis = ml => (regua && ml != null ? Math.floor(ml / regua.ml) : null)

    // 1º: o que o usuário vinculou à mão. Uma chave pode cair em várias compras
    // da mesma essência — dedup por id de supply para não somar a mesma compra
    // duas vezes. Se o vínculo existir mas nenhuma compra casar (essência apagada
    // depois de vinculada), cai para as fontes de baixo em vez de devolver zero.
    const chaves = chavesPorProduto.get(product.id)
    if (chaves && chaves.length > 0) {
      const achadas = [...new Map(
        chaves.flatMap(k => porChave.get(k) || []).map(e => [e.id, e])
      ).values()]
      if (achadas.length > 0) {
        const ml = achadas.reduce((s, e) => s + parseFloat(e.quantity_available || 0), 0)
        return {
          ...base,
          essence_ml:       ml,
          essence_source:   'vinculo',
          essence_count:    achadas.length,
          batches_possible: lotesPossiveis(ml),
          essence_by_lab:   porLaboratorio(achadas),
        }
      }
    }

    const ids = porProduto.get(product.id)
    if (ids && ids.length > 0) {
      const ml = ids.reduce((s, id) => s + (saldo[id] || 0), 0)
      return {
        ...base,
        essence_ml:       ml,
        essence_source:   'lote',
        essence_count:    ids.length,
        batches_possible: lotesPossiveis(ml),
        essence_by_lab:   porLaboratorio(ids.map(id => essenciaPorId.get(id)).filter(Boolean)),
      }
    }
    const chave = `${norm(product.inspiration_brand)}|${norm(product.inspiration_name)}`
    const lista = porMarcaNome.get(chave) || porNome.get(norm(product.inspiration_name))
    if (lista && lista.length > 0) {
      const ml = lista.reduce((s, e) => s + parseFloat(e.quantity_available || 0), 0)
      return {
        ...base,
        essence_ml:       ml,
        essence_source:   'inspiracao',
        essence_count:    lista.length,
        batches_possible: lotesPossiveis(ml),
        essence_by_lab:   porLaboratorio(lista),
      }
    }
    return { ...base, essence_ml: null, essence_source: null, essence_count: 0, batches_possible: null, essence_by_lab: [] }
  }
}

// ─── PRODUTO ACABADO POR SKU ──────────────────────────────────────────────────
// bottlings liga a products por SKU (product_ref). Agrupado ANTES de qualquer
// join para não multiplicar o estoque pelo nº de itens de pedido do produto.
// Separa venda de brinde e ignora envase inativo — mesma regra que o resto do
// sistema já usa (getReadyBottlingsByProduct, stockSummary) e que ESTE relatório
// não aplicava: brinde entrava no "Prontos" e inflava a coluna.
async function readyUnitsBySku () {
  const rows = await db('bottlings')
    .whereNotNull('product_ref').where('product_ref', '<>', '')
    .where('active', true)
    .where('quantity_available', '>', 0)
    .whereIn('type', ['normal', 'brinde'])
    .groupBy('product_ref', 'type')
    .select('product_ref', 'type')
    .sum('quantity_available as un')

  const ready = {}, gifts = {}
  for (const r of rows) {
    const alvo = r.type === 'brinde' ? gifts : ready
    alvo[r.product_ref] = (alvo[r.product_ref] || 0) + (parseInt(r.un) || 0)
  }
  return { ready, gifts }
}

// Lotes agrupados por produto — a mesma lista que alimenta a linha expandida das
// duas abas.
//
// `includeEmpty` traz também os lotes esgotados (Finalizado / remaining_ml = 0).
// O ranking de vendidos continua só com lote vivo (é "o que dá para vender");
// já o Estoque rápido precisa dos esgotados para mostrar o projeto zerado em vez
// de sumir com ele da lista.
// Laboratório de cada lote, para a linha expandida do Estoque rápido.
//   1. 'essencia': fornecedor(es) das essências gravadas no lote — a fonte certa;
//   2. 'codigo':   segmento LLLL do código novo (L_PPPPP_FFFFF_LLLL_AAAAMMDD_N),
//                  que é o nº do NOME do laboratório ("Laboratório 4" → 0004);
//   3. nada: os lotes da importação ("LOTE-000NN") nasceram sem essência e sem
//      lab no código — não há de onde tirar, e NÃO se deduz pelo vínculo
//      essência×projeto, que de propósito não carrega laboratório.
async function buildLotLabIndex () {
  const [linhas, fornecedores] = await Promise.all([
    db('batch_essences as be')
      .join('supplies as s', 's.id', 'be.supply_id')
      .leftJoin('suppliers as sup', 'sup.id', 's.supplier_id')
      .select('be.batch_id', 'sup.name as supplier_name')
      .orderBy('be.id', 'asc'),
    db('suppliers').select('id', 'name'),
  ])
  const porLote = new Map()
  for (const r of linhas) {
    if (!r.supplier_name) continue
    if (!porLote.has(r.batch_id)) porLote.set(r.batch_id, [])
    const arr = porLote.get(r.batch_id)
    if (!arr.includes(r.supplier_name)) arr.push(r.supplier_name)
  }
  // nº do laboratório → nome, só para fornecedores com número no nome (é o
  // que o código grava); número repetido em dois nomes fica sem nome.
  const porNumero = new Map()
  for (const f of fornecedores) {
    const m = String(f.name || '').match(/(\d+)(?!.*\d)/)
    if (!m) continue
    const n = parseInt(m[1], 10)
    porNumero.set(n, porNumero.has(n) ? null : f.name)
  }
  return function labDe (lote) {
    const doLote = porLote.get(lote.id)
    if (doLote && doLote.length) return { labs: doLote, lab_source: 'essencia' }
    const m = String(lote.batch_code || '').match(/^L_\d+_\d+_(\d{4})_\d{8}_\d+$/)
    const n = m ? parseInt(m[1], 10) : 0
    if (n > 0) return { labs: [porNumero.get(n) || `Laboratório ${n}`], lab_source: 'codigo' }
    return { labs: [], lab_source: null }
  }
}

async function buildBatchIndex ({ includeEmpty = false, withLabs = false } = {}) {
  let q = db('batches as b')
    .leftJoin('formulas as f', 'f.id', 'b.formula_id')
    .whereNotNull('b.product_id')
    .orderBy('b.reduced_lot_number', 'asc')
    .select('b.id', 'b.product_id', 'b.batch_code', 'b.reduced_lot_number', 'b.remaining_ml',
            'b.quantity_ml', 'b.status', 'b.production_date', 'b.maceration_end', 'b.cost_per_ml',
            'f.name as formula_name')

  if (!includeEmpty) {
    q = q.whereNot('b.status', 'Finalizado').where('b.remaining_ml', '>', 0)
  }

  const lotes = await q
  const labDe = withLabs ? await buildLotLabIndex() : null

  const porProduto = new Map()
  for (const l of lotes) {
    let e = porProduto.get(l.product_id)
    if (!e) { e = { ml: 0, lotes: 0, lotes_com_saldo: 0, macerating_ml: 0, lots: [] }; porProduto.set(l.product_id, e) }
    const ml = parseFloat(l.remaining_ml || 0)
    // Saldo só conta de lote vivo: existem 21 lotes Finalizados com sobra de ml
    // que o resto do sistema já trata como encerrados. Eles entram na lista de
    // lotes (para o projeto aparecer e o histórico ficar visível), mas NÃO no
    // total de estoque — senão este relatório passa a divergir de todos os outros.
    const vivo = ml > 0 && l.status !== 'Finalizado'
    if (vivo) { e.ml += ml; e.lotes_com_saldo += 1 }
    e.lotes += 1
    if (l.status === 'Em maceração') e.macerating_ml += ml
    e.lots.push({
      id: l.id, batch_code: l.batch_code, reduced_lot_number: l.reduced_lot_number,
      remaining_ml: ml, quantity_ml: parseFloat(l.quantity_ml || 0),
      status: l.status, production_date: l.production_date,
      maceration_end: l.maceration_end, cost_per_ml: l.cost_per_ml,
      formula_name: l.formula_name,
      ...(labDe ? labDe(l) : {}),
    })
  }
  return porProduto
}

// ─── ESTOQUE POR PRODUTO ──────────────────────────────────────────────────────
// Três naturezas diferentes, não somáveis: líquido em lote (ml), frasco de venda
// já envasado (unidades) e frasco de brinde (unidades).
async function buildStockIndex () {
  const [porProduto, { ready, gifts }] = await Promise.all([buildBatchIndex(), readyUnitsBySku()])

  return function stockFor (product) {
    const l = porProduto.get(product.id) || { ml: 0, lotes: 0, macerating_ml: 0, lots: [] }
    return {
      stock_ml:      l.ml,
      stock_batches: l.lotes,
      macerating_ml: l.macerating_ml,
      lots:          l.lots,
      ready_units:   product.sku ? (ready[product.sku] || 0) : 0,
      gift_units:    product.sku ? (gifts[product.sku] || 0) : 0,
    }
  }
}

// ─── 1. PERFUMES MAIS VENDIDOS ────────────────────────────────────────────────
exports.topProducts = async (req, res) => {
  try {
    const { start, end } = req.query

    let q = db('order_items as oi')
      .join('orders as o', 'o.id', 'oi.order_id')
      .whereIn('o.status', SOLD_STATUSES)
      .whereNotNull('oi.product_id')
      .groupBy('oi.product_id', 'oi.volume_ml')
      .select('oi.product_id', 'oi.volume_ml')
      .sum('oi.quantity as un')
      .select(db.raw('SUM(oi.quantity * oi.unit_price) AS receita'))
    q = periodFilter(q, 'o.created_at', { start, end })
    q = legacyFilter(q, 'o.is_legacy', wantsLegacy(req.query))
    const vendas = await q

    if (vendas.length === 0) return res.json({ data: [], volumes: VOLUME_COLUMNS, totals: null })

    const ids = [...new Set(vendas.map(v => v.product_id))]
    const produtos = await db('products').whereIn('id', ids)
      .select('id', 'project_name', 'commercial_name', 'inspiration_brand', 'inspiration_name', 'sku')
    const porId = Object.fromEntries(produtos.map(p => [p.id, p]))

    const [essenceFor, stockFor] = await Promise.all([buildEssenceIndex(), buildStockIndex()])

    const linhas = new Map()
    for (const v of vendas) {
      const p = porId[v.product_id]
      if (!p) continue
      let row = linhas.get(v.product_id)
      if (!row) {
        row = {
          product_id:        p.id,
          sku:               p.sku,
          project_name:      p.project_name,
          commercial_name:   p.commercial_name,
          inspiration_brand: p.inspiration_brand,
          inspiration_name:  p.inspiration_name,
          by_volume:         {},
          other_units:       0,
          units:             0,
          ml_sold:           0,
          revenue:           0,
          ...stockFor(p),
          ...essenceFor(p),
        }
        linhas.set(v.product_id, row)
      }
      const vol = parseFloat(v.volume_ml)
      const un  = parseInt(v.un || 0)
      if (VOLUME_COLUMNS.includes(vol)) row.by_volume[vol] = (row.by_volume[vol] || 0) + un
      else row.other_units += un
      row.units   += un
      row.ml_sold += un * vol
      row.revenue += parseFloat(v.receita || 0)
    }

    // Ranking por RECEITA (decisão do cliente): o que mais vendeu em dinheiro,
    // não em quantidade. Empate desce para frascos e depois ml.
    const data = [...linhas.values()]
      .sort((a, b) => b.revenue - a.revenue || b.units - a.units || b.ml_sold - a.ml_sold)
      .map((r, i) => ({
        ...r,
        rank:             i + 1,
        revenue:          money(r.revenue),
        stock_ml:         money(r.stock_ml),
        macerating_ml:    money(r.macerating_ml),
        essence_ml:       r.essence_ml == null ? null : money(r.essence_ml),
        essence_ml_batch: r.essence_ml_batch == null ? null : money(r.essence_ml_batch),
      }))

    res.json({
      data,
      volumes: VOLUME_COLUMNS,
      totals: {
        produtos: data.length,
        units:    data.reduce((s, r) => s + r.units, 0),
        ml_sold:  data.reduce((s, r) => s + r.ml_sold, 0),
        revenue:  money(data.reduce((s, r) => s + r.revenue, 0)),
      },
    })
  } catch (e) {
    console.error('Error building top products report:', e)
    res.status(500).json({ error: e.message })
  }
}

// ─── 2. MAIORES CLIENTES ──────────────────────────────────────────────────────
exports.topCustomers = async (req, res) => {
  try {
    const { start, end } = req.query

    let q = db('orders as o')
      .leftJoin('customers as c', 'c.id', 'o.customer_id')
      .whereIn('o.status', SOLD_STATUSES)
      .select(
        'o.id', 'o.code', 'o.status', 'o.created_at', 'o.customer_id',
        'o.discount', 'o.coupon_discount', 'o.shipping',
        'o.amount_paid', 'o.payment_date', 'o.payment_method',
        'c.name as customer_name', 'c.phone as customer_phone'
      )
      .select('o.is_legacy')
    q = periodFilter(q, 'o.created_at', { start, end })
    q = legacyFilter(q, 'o.is_legacy', wantsLegacy(req.query))
    const pedidos = await q

    if (pedidos.length === 0) return res.json({ data: [], totals: null })

    // Subtotal por pedido = Σ preço × qtd dos itens (mesma conta do resumo do pedido)
    const subtotais = await db('order_items')
      .whereIn('order_id', pedidos.map(p => p.id))
      .groupBy('order_id')
      .select('order_id')
      .select(db.raw('SUM(quantity * unit_price) AS subtotal'))
    const subtotalPorPedido = Object.fromEntries(
      subtotais.map(r => [r.order_id, parseFloat(r.subtotal || 0)]))

    const clientes = new Map()
    for (const p of pedidos) {
      const subtotal = subtotalPorPedido[p.id] || 0
      const total = subtotal
        - parseFloat(p.discount || 0)
        - parseFloat(p.coupon_discount || 0)
        + parseFloat(p.shipping || 0)
      // Pedido antigo (importado por planilha) chega SEM pagamento registrado —
      // em produção os 1.014 têm `amount_paid` nulo, sem exceção. Como eles são
      // histórico de venda já entregue, contá-los pelo saldo punha R$ 117 mil de
      // dívida fantasma no cartão "Em aberto", contra R$ 2 mil de dívida real.
      // Decisão do usuário (22/09/2026): pedido antigo sem pagamento registrado
      // vale como QUITADO — assim Vendido continua igual a Recebido + Em aberto.
      // A guarda é o `amount_paid == null` junto: no dia em que alguém registrar
      // o pagamento (parcial, inclusive) de um pedido importado, quem manda é o
      // valor registrado, não esta regra.
      const pago = p.amount_paid != null
        ? parseFloat(p.amount_paid)
        : (p.is_legacy ? total : null)

      const key = p.customer_id || 0
      let c = clientes.get(key)
      if (!c) {
        c = {
          customer_id:    p.customer_id,
          customer_name:  p.customer_name || 'Cliente não informado',
          customer_phone: p.customer_phone || null,
          orders:         0,
          total:          0,
          paid:           0,
          unpaid_orders:  0,
          last_order:     null,
          order_list:     [],
        }
        clientes.set(key, c)
      }
      c.orders += 1
      c.total  += total
      c.paid   += pago || 0
      if (pago == null) c.unpaid_orders += 1
      if (!c.last_order || new Date(p.created_at) > new Date(c.last_order)) c.last_order = p.created_at
      c.order_list.push({
        id: p.id, code: p.code, status: p.status, created_at: p.created_at,
        total, paid: pago, payment_method: p.payment_method, payment_date: p.payment_date,
        is_legacy: !!p.is_legacy,
      })
    }

    const data = [...clientes.values()]
      .map(c => ({
        ...c,
        total:       money(c.total),
        paid:        money(c.paid),
        open_amount: money(c.total - c.paid),
        avg_ticket:  money(c.orders > 0 ? c.total / c.orders : 0),
        order_list:  c.order_list
          .map(o => ({ ...o, total: money(o.total), paid: o.paid == null ? null : money(o.paid) }))
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)),
      }))
      .sort((a, b) => b.paid - a.paid || b.total - a.total)
      .map((c, i) => ({ ...c, rank: i + 1 }))

    res.json({
      data,
      totals: {
        clientes:    data.length,
        orders:      data.reduce((s, c) => s + c.orders, 0),
        total:       money(data.reduce((s, c) => s + c.total, 0)),
        paid:        money(data.reduce((s, c) => s + c.paid, 0)),
        open_amount: money(data.reduce((s, c) => s + c.open_amount, 0)),
      },
    })
  } catch (e) {
    console.error('Error building top customers report:', e)
    res.status(500).json({ error: e.message })
  }
}

// ─── 3. LISTA RÁPIDA DE ESTOQUE ───────────────────────────────────────────────
// A lista é dirigida por PRODUTO, não por lote.
//
// Dirigir por lote (`join batches` + `remaining_ml > 0` + status <> Finalizado)
// fazia o projeto inteiro DESAPARECER assim que o último lote esgotava: o cliente
// procurava "Scandal Absolu Masculino" — que existe, tem lote Finalizado com 0 ml
// e aparece como esgotado na Consulta de Lotes — e não achava linha nenhuma aqui.
// "Não tenho" precisa ser visível como ZERO; sumir da lista é indistinguível de
// "não existe", e some também da ordenação por estoque (menor → maior).
//
// Entra TODO projeto cadastrado, inclusive o que nunca virou lote nem envase
// (29 em produção): o cliente usa esta tela como retrato do catálogo — "por mais
// que não tenha lote, o projeto já está lançado e eu posso produzir" — e exporta
// daqui para o Excel. Quem nunca produziu vem com `sem_lote: true`, para a tela
// distinguir "esgotei" de "nunca produzi", que são coisas diferentes.
exports.stockOverview = async (req, res) => {
  try {
    const [porProduto, { ready, gifts }, essenceFor] = await Promise.all([
      buildBatchIndex({ includeEmpty: true, withLabs: true }),
      readyUnitsBySku(),
      // Mesmo índice da aba "Mais vendidos" (pedido do cliente, 10/10/2026):
      // consultando o estoque ele já quer saber se há essência para repor.
      // O índice é construído UMA vez; `essenceFor` depois é lookup em memória,
      // então o custo não cresce com os ~480 projetos.
      buildEssenceIndex(),
    ])

    const produtos = await db('products')
      .select('id', 'sku', 'project_name', 'commercial_name',
              'inspiration_brand', 'inspiration_name')

    const data = []
    for (const p of produtos) {
      const l           = porProduto.get(p.id)
      const ready_units = p.sku ? (ready[p.sku] || 0) : 0
      const gift_units  = p.sku ? (gifts[p.sku] || 0) : 0

      const stock_ml = money(l ? l.ml : 0)
      const ess      = essenceFor(p)
      data.push({
        product_id:        p.id,
        sku:               p.sku,
        project_name:      p.project_name,
        commercial_name:   p.commercial_name,
        inspiration_brand: p.inspiration_brand || '—',
        inspiration_name:  p.inspiration_name || '—',
        stock_ml,
        // `batches` conta TODOS os lotes, para bater com o que a linha expandida
        // lista; `batches_with_stock` é quanto disso ainda tem saldo.
        batches:            l ? l.lotes : 0,
        batches_with_stock: l ? l.lotes_com_saldo : 0,
        macerating_ml:      money(l ? l.macerating_ml : 0),
        ready_units,
        gift_units,
        sem_estoque:        stock_ml === 0 && ready_units === 0 && gift_units === 0,
        // Nunca produziu: não é "esgotado", é "não comecei". A tela mostra
        // rótulos diferentes e o filtro do cliente usa este campo.
        sem_lote:           !l,
        lots:               l ? l.lots : [],
        // `essence_source` ('vinculo' | 'lote' | 'inspiracao') viaja junto para a
        // tela marcar o que é palpite — mesma convenção de `topProducts`.
        // Espalha primeiro e sobrescreve depois: os dois campos de ml precisam
        // passar por `money()`, senão a tela mostra 12662.799999999967.
        ...ess,
        essence_ml:       ess.essence_ml       == null ? null : money(ess.essence_ml),
        essence_ml_batch: ess.essence_ml_batch == null ? null : money(ess.essence_ml_batch),
      })
    }

    data.sort((a, b) =>
      (a.inspiration_brand || '').localeCompare(b.inspiration_brand || '', 'pt-BR', { sensitivity: 'base' }) ||
      (a.project_name || '').localeCompare(b.project_name || '', 'pt-BR', { sensitivity: 'base' })
    )

    const comEstoque = data.filter(r => !r.sem_estoque)

    res.json({
      data,
      totals: {
        listados:      data.length,
        produtos:      comEstoque.length,
        // "Esgotado" = já produziu e zerou. "Nunca produzido" conta à parte, senão
        // o cartão de esgotados passa a misturar projeto vendido com projeto novo.
        esgotados:     data.filter(r => r.sem_estoque && !r.sem_lote).length,
        sem_lote:      data.filter(r => r.sem_lote).length,
        stock_ml:      money(data.reduce((s, r) => s + r.stock_ml, 0)),
        macerating_ml: money(data.reduce((s, r) => s + r.macerating_ml, 0)),
        batches:       data.reduce((s, r) => s + r.batches, 0),
        ready_units:   data.reduce((s, r) => s + r.ready_units, 0),
        gift_units:    data.reduce((s, r) => s + r.gift_units, 0),
      },
    })
  } catch (e) {
    console.error('Error building stock overview report:', e)
    res.status(500).json({ error: e.message })
  }
}

// ─── 4. BALANCETE MENSAL ──────────────────────────────────────────────────────
// Pedido do cliente (21/09/2026, áudios): "eu não tenho realmente o balancete do
// quanto eu gasto no mês, e quanto tá entrando de dinheiro... e aí ele me dá um
// balancete final com as vendas pra eu ver quanto que realmente teve de lucro."
//
// ⚠️ ISTO É REGIME DE CAIXA, NÃO CUSTO DO PRODUTO VENDIDO. A coluna de saídas é
// o que ele PAGOU no mês (`supplies.purchase_date` + despesas manuais), não o
// custo do que saiu pela porta. Comprar 2 mil reais de essência em setembro
// aparece todo em setembro, mesmo que vire perfume em dezembro. Some-se a isso
// que álcool e água ficam fora do cadastro por opção dele, e o resultado NÃO é
// margem do produto — a tela diz isso em letras, porque a pergunta que ele fez
// ("lucro real") é justamente a que este número não responde sozinho.
//
// Entradas usam `created_at` do pedido: é a data que TODO pedido tem. Só 80 dos
// 95 pedidos do sistema têm `payment_date`, então pagar por data de pagamento
// perderia pedido. Os 1.014 antigos têm datas reais espalhadas de fev a ago/2026
// (~105 por mês), ou seja, são vendas daqueles meses — entram por padrão, e o
// `include_legacy=false` isola o que o sistema vendeu, igual às outras abas.
exports.balancete = async (req, res) => {
  try {
    const month = String(req.query.month || '').trim()
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ error: 'Informe o mês no formato YYYY-MM' })
    }
    const [ano, mes] = month.split('-').map(Number)
    const inicio = `${month}-01`
    const fim    = `${month}-${String(new Date(ano, mes, 0).getDate()).padStart(2, '0')}`
    const incluirLegado = wantsLegacy(req.query)

    // ── ENTRADAS: vendas do mês ───────────────────────────────────────────────
    let qPedidos = db('orders as o')
      .whereIn('o.status', SOLD_STATUSES)
      // Dia de Brasília, não de UTC (ver diaNegocioSql).
      .whereRaw(`${diaNegocioSql('o.created_at')} BETWEEN ?::date AND ?::date`, [BUSINESS_TZ, inicio, fim])
      .select('o.id', 'o.discount', 'o.coupon_discount', 'o.shipping', 'o.amount_paid', 'o.is_legacy')
    qPedidos = legacyFilter(qPedidos, 'o.is_legacy', incluirLegado)
    const pedidos = await qPedidos

    const subtotais = pedidos.length > 0
      ? await db('order_items').whereIn('order_id', pedidos.map(p => p.id))
          .groupBy('order_id').select('order_id')
          .select(db.raw('SUM(quantity * unit_price) AS subtotal'))
      : []
    const subtotalPorPedido = Object.fromEntries(subtotais.map(r => [r.order_id, parseFloat(r.subtotal || 0)]))

    let vendido = 0, recebido = 0
    for (const p of pedidos) {
      const total = (subtotalPorPedido[p.id] || 0)
        - parseFloat(p.discount || 0) - parseFloat(p.coupon_discount || 0) + parseFloat(p.shipping || 0)
      vendido += total
      // Mesma regra da aba Clientes: pedido antigo sem pagamento registrado
      // conta como quitado (ver topCustomers).
      recebido += p.amount_paid != null ? parseFloat(p.amount_paid) : (p.is_legacy ? total : 0)
    }

    // ── SAÍDAS 1: compras de insumo cadastradas ───────────────────────────────
    // `total_amount_paid` e não quantidade × custo unitário: é o que ele pagou de
    // fato, com frete e arredondamento de negociação dentro. Somar o derivado
    // faria o relatório discordar do extrato dele.
    const compras = await db('supplies')
      .whereNotNull('purchase_date')
      .where('purchase_date', '>=', inicio).where('purchase_date', '<=', fim)
      .groupBy('type').select('type')
      .select(db.raw('COUNT(*)::int AS itens'))
      .select(db.raw('COALESCE(SUM(total_amount_paid), 0) AS valor'))
    const comprasPorTipo = compras.map(c => ({
      type: c.type || 'Sem tipo', itens: c.itens, valor: money(c.valor),
    })).sort((a, b) => b.valor - a.valor)
    const totalCompras = comprasPorTipo.reduce((s, c) => s + c.valor, 0)

    // ── SAÍDAS 2: despesas lançadas à mão ─────────────────────────────────────
    const despesas = await db('monthly_expenses')
      .where('expense_date', '>=', inicio).where('expense_date', '<=', fim)
      .orderBy('expense_date', 'desc').orderBy('id', 'desc')
      .select('*')
    const totalDespesas = despesas.reduce((s, d) => s + parseFloat(d.amount || 0), 0)

    const despesasPorCategoria = Object.values(
      despesas.reduce((acc, d) => {
        const k = (d.category || '').trim() || 'Sem categoria'
        acc[k] = acc[k] || { category: k, itens: 0, valor: 0 }
        acc[k].itens += 1
        acc[k].valor += parseFloat(d.amount || 0)
        return acc
      }, {})
    ).map(c => ({ ...c, valor: money(c.valor) })).sort((a, b) => b.valor - a.valor)

    const saidas = money(totalCompras + totalDespesas)
    res.json({
      month,
      include_legacy: incluirLegado,
      entradas: {
        vendido:  money(vendido),
        recebido: money(recebido),
        pedidos:  pedidos.length,
        pedidos_antigos: pedidos.filter(p => p.is_legacy).length,
      },
      saidas: {
        total: saidas,
        compras: { total: money(totalCompras), por_tipo: comprasPorTipo },
        manuais: { total: money(totalDespesas), itens: despesas.length, por_categoria: despesasPorCategoria, lista: despesas },
      },
      // Resultado sobre o RECEBIDO: é a conta de caixa (o que entrou menos o que
      // saiu). O vendido a prazo ainda não é dinheiro na mão.
      resultado: money(recebido - saidas),
      resultado_por_vendido: money(vendido - saidas),
    })
  } catch (e) {
    console.error('Error building balancete:', e)
    res.status(500).json({ error: e.message })
  }
}

// ─── 5. HISTÓRICO DO CLIENTE ──────────────────────────────────────────────────
// "Quais perfumes esta pessoa já comprou, e o que eu já mandei de brinde?"
// Antes disso a resposta exigia abrir pedido por pedido — o maior cliente tem 52
// pedidos e 117 perfumes distintos, então na prática ele consultava a planilha
// velha. Serve para dois usos que ele nomeou: entender o gosto (para mandar
// mostra parecida) e não repetir brinde.
//
// Agrupa por PROJETO, com detalhe por volume. Os 3.305 itens de pedido têm
// `product_id` — inclusive os 2.846 importados da planilha —, então o histórico
// inteiro agrupa por projeto sem depender do nome digitado.
//
// ⚠️ BRINDE VEM DE DUAS FONTES, e a origem viaja junto com o número (como a
// essência do projeto faz), porque uma delas é interpretação:
//   'registrado' → `order_gifts`, o brinde de verdade da era do sistema (19 em
//                  produção). Liga ao projeto por `bottlings.product_ref =
//                  products.sku`, nunca por `order_items` (fan-out).
//   'historico'  → item de pedido com `unit_price = 0`. São 798 em produção,
//                  todos em pedido antigo: é como o brinde aparecia na planilha.
//                  Decisão do usuário (27/09/2026): preço zero = brinde.
// Item de preço zero NÃO entra em `units`/`revenue` — senão o "comprou" mistura
// com o "ganhou", que é exatamente a distinção que ele precisa ver.
exports.customerHistory = async (req, res) => {
  try {
    const customerId = parseInt(req.query.customer_id)
    if (!Number.isInteger(customerId)) {
      return res.status(400).json({ error: 'Informe o cliente (customer_id)' })
    }
    const { start, end } = req.query
    const incluirLegado = wantsLegacy(req.query)

    const cliente = await db('customers').where('id', customerId)
      .select('id', 'name', 'phone', 'email', 'city', 'state', 'active').first()
    if (!cliente) return res.status(404).json({ error: 'Cliente não encontrado' })

    // ── Itens comprados e brindes de histórico (preço zero) ───────────────────
    let qItens = db('order_items as oi')
      .join('orders as o', 'o.id', 'oi.order_id')
      .where('o.customer_id', customerId)
      .whereIn('o.status', SOLD_STATUSES)
      .whereNotNull('oi.product_id')
      .select('oi.product_id', 'oi.volume_ml', 'oi.quantity', 'oi.unit_price',
              'o.id as order_id', 'o.code', 'o.created_at', 'o.is_legacy')
    qItens = periodFilter(qItens, 'o.created_at', { start, end })
    qItens = legacyFilter(qItens, 'o.is_legacy', incluirLegado)
    const itens = await qItens

    // ── Brindes registrados (order_gifts → bottlings → products por sku) ──────
    let qBrindes = db('order_gifts as g')
      .join('orders as o', 'o.id', 'g.order_id')
      .join('bottlings as b', 'b.id', 'g.bottling_id')
      .leftJoin('products as p', 'p.sku', 'b.product_ref')
      .where('o.customer_id', customerId)
      .whereIn('o.status', SOLD_STATUSES)
      .select('p.id as product_id', 'b.product_name', 'b.volume_ml', 'g.quantity',
              'o.id as order_id', 'o.code', 'o.created_at', 'o.is_legacy')
    qBrindes = periodFilter(qBrindes, 'o.created_at', { start, end })
    qBrindes = legacyFilter(qBrindes, 'o.is_legacy', incluirLegado)
    const brindes = await qBrindes

    // Nº de pedidos do cliente no período (conta o pedido, não a linha)
    let qPedidos = db('orders as o')
      .where('o.customer_id', customerId)
      .whereIn('o.status', SOLD_STATUSES)
      .select('o.id', 'o.created_at')
    qPedidos = periodFilter(qPedidos, 'o.created_at', { start, end })
    qPedidos = legacyFilter(qPedidos, 'o.is_legacy', incluirLegado)
    const pedidos = await qPedidos

    const ids = [...new Set([
      ...itens.map(i => i.product_id),
      ...brindes.map(g => g.product_id),
    ].filter(Boolean))]

    const produtos = ids.length > 0
      ? await db('products').whereIn('id', ids)
          .select('id', 'project_name', 'commercial_name', 'inspiration_brand', 'inspiration_name', 'sku')
      : []
    const porId = Object.fromEntries(produtos.map(p => [p.id, p]))

    const linhas = new Map()
    const novaLinha = (p) => ({
      product_id:        p.id,
      sku:               p.sku,
      project_name:      p.project_name,
      commercial_name:   p.commercial_name,
      inspiration_brand: p.inspiration_brand,
      inspiration_name:  p.inspiration_name,
      by_volume:         {},
      other_units:       0,
      units:             0,        // frascos COMPRADOS (preço > 0)
      ml:                0,
      revenue:           0,
      gift_units:        0,        // frascos recebidos de brinde
      gift_registered:   0,        // dos quais vieram de order_gifts
      gift_historic:     0,        // dos quais vieram de item com preço zero
      orders:            new Set(),
      first_purchase:    null,
      last_purchase:     null,
      lines:             [],       // detalhe expansível, um por pedido/volume
    })

    const pegaLinha = (produto) => {
      let row = linhas.get(produto.id)
      if (!row) { row = novaLinha(produto); linhas.set(produto.id, row) }
      return row
    }

    for (const i of itens) {
      const p = porId[i.product_id]
      if (!p) continue
      const row   = pegaLinha(p)
      const un    = parseInt(i.quantity || 0)
      const vol   = parseFloat(i.volume_ml || 0)
      const preco = parseFloat(i.unit_price || 0)
      const ehBrinde = preco === 0

      if (ehBrinde) {
        row.gift_units    += un
        row.gift_historic += un
      } else {
        if (VOLUME_COLUMNS.includes(vol)) row.by_volume[vol] = (row.by_volume[vol] || 0) + un
        else row.other_units += un
        row.units   += un
        row.ml      += un * vol
        row.revenue += un * preco
      }

      row.orders.add(i.order_id)
      if (!row.first_purchase || new Date(i.created_at) < new Date(row.first_purchase)) row.first_purchase = i.created_at
      if (!row.last_purchase  || new Date(i.created_at) > new Date(row.last_purchase))  row.last_purchase  = i.created_at
      row.lines.push({
        order_id: i.order_id, code: i.code, created_at: i.created_at,
        volume_ml: vol, quantity: un, unit_price: money(preco),
        line_total: money(un * preco),
        is_legacy: !!i.is_legacy,
        is_gift: ehBrinde,
        gift_source: ehBrinde ? 'historico' : null,
      })
    }

    // Brinde registrado sem projeto casado (envase cujo `product_ref` não achou
    // sku) não some: entra como linha própria, identificada pelo nome do envase.
    const brindesSoltos = []
    for (const g of brindes) {
      const un  = parseInt(g.quantity || 0)
      const vol = parseFloat(g.volume_ml || 0)
      const p   = g.product_id ? porId[g.product_id] : null
      if (!p) {
        brindesSoltos.push({
          product_name: g.product_name, volume_ml: vol, quantity: un,
          order_id: g.order_id, code: g.code, created_at: g.created_at,
        })
        continue
      }
      const row = pegaLinha(p)
      row.gift_units      += un
      row.gift_registered += un
      row.orders.add(g.order_id)
      if (!row.last_purchase || new Date(g.created_at) > new Date(row.last_purchase)) row.last_purchase = g.created_at
      if (!row.first_purchase || new Date(g.created_at) < new Date(row.first_purchase)) row.first_purchase = g.created_at
      row.lines.push({
        order_id: g.order_id, code: g.code, created_at: g.created_at,
        volume_ml: vol, quantity: un, unit_price: 0, line_total: 0,
        is_legacy: !!g.is_legacy, is_gift: true, gift_source: 'registrado',
      })
    }

    // Ordena pelo que ele mais "pegou" — comprado + brinde —, que é a pergunta
    // ("do maior consumo para o menor"). Empate desce para dinheiro.
    const data = [...linhas.values()]
      .map(r => ({
        ...r,
        orders_count: r.orders.size,
        orders:       undefined,
        revenue:      money(r.revenue),
        ml:           money(r.ml),
        gift_source:  r.gift_registered > 0 && r.gift_historic > 0 ? 'ambos'
                    : r.gift_registered > 0 ? 'registrado'
                    : r.gift_historic > 0 ? 'historico' : null,
        lines:        r.lines.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)),
      }))
      .sort((a, b) =>
        (b.units + b.gift_units) - (a.units + a.gift_units) ||
        b.revenue - a.revenue ||
        String(a.project_name || '').localeCompare(String(b.project_name || ''), 'pt-BR'))
      .map((r, i) => ({ ...r, rank: i + 1 }))

    // Marcas de inspiração mais compradas — o atalho do "sei o gosto dele".
    const marcas = new Map()
    for (const r of data) {
      const marca = (r.inspiration_brand || '').trim() || '—'
      const m = marcas.get(marca) || { brand: marca, units: 0, gift_units: 0, revenue: 0, perfumes: 0 }
      m.units      += r.units
      m.gift_units += r.gift_units
      m.revenue    += r.revenue
      m.perfumes   += 1
      marcas.set(marca, m)
    }
    const brands = [...marcas.values()]
      .sort((a, b) => (b.units + b.gift_units) - (a.units + a.gift_units) || b.revenue - a.revenue)
      .map(m => ({ ...m, revenue: money(m.revenue) }))

    // Comparador explícito: `created_at` vem como Date, e `.sort()` sem função
    // ordena pela representação em texto ("Fri Nov 20 2025" antes de "Sat Feb 21
    // 2026" por causa do F), o que invertia primeira e última compra.
    const datas = pedidos.map(p => p.created_at).filter(Boolean)
      .sort((a, b) => new Date(a) - new Date(b))
    const receita = data.reduce((s, r) => s + r.revenue, 0)

    res.json({
      customer: {
        id: cliente.id, name: cliente.name, phone: cliente.phone,
        email: cliente.email, city: cliente.city, state: cliente.state,
        active: cliente.active,
      },
      data,
      volumes: VOLUME_COLUMNS,
      brands,
      unmatched_gifts: brindesSoltos,
      totals: {
        perfumes:    data.length,
        units:       data.reduce((s, r) => s + r.units, 0),
        gift_units:  data.reduce((s, r) => s + r.gift_units, 0),
        ml:          money(data.reduce((s, r) => s + r.ml, 0)),
        revenue:     money(receita),
        orders:      pedidos.length,
        first_order: datas[0] || null,
        last_order:  datas[datas.length - 1] || null,
        avg_ticket:  pedidos.length > 0 ? money(receita / pedidos.length) : null,
        include_legacy: incluirLegado,
      },
    })
  } catch (e) {
    console.error('Error building customer history report:', e)
    res.status(500).json({ error: e.message })
  }
}

exports.SOLD_STATUSES = SOLD_STATUSES
