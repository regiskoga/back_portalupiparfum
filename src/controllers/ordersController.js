/**
 * Orders Controller
 * Gerencia pedidos com motor de decisão automática
 */

const { db } = require('../models/db')
const orderDecisionEngine = require('../services/orderDecisionEngine')
const activityLogger = require('../services/activityLogger')
const events = require('../services/events')
const { mesLocal } = require('../utils/localDate')

// ─── VERIFICAÇÃO DE BRINDE DUPLICADO (PROMPT #3) ──────────────────────────────
async function checkGiftDuplication(customer_id, gift_name) {
  try {
    const existingGifts = await db('customer_gifts')
      .where('customer_id', customer_id)
      .where('gift_name', 'ilike', `%${gift_name}%`)
      .orderBy('given_at', 'desc')
      .limit(1)
    
    if (existingGifts.length > 0) {
      const lastGift = existingGifts[0]
      const daysSince = Math.floor((new Date() - new Date(lastGift.given_at)) / (1000 * 60 * 60 * 24))
      
      return {
        isDuplicate: true,
        warning: `⚠️ ATENÇÃO: Cliente já recebeu "${gift_name}" há ${daysSince} dias`,
        lastGiven: lastGift.given_at,
        daysSince
      }
    }
    
    return { isDuplicate: false }
  } catch (error) {
    console.error('❌ Erro ao verificar brinde duplicado:', error)
    return { isDuplicate: false, error: error.message }
  }
}

/**
 * Helper compartilhado (tarefas ③ e ④): dado um conjunto de product_id,
 * retorna um mapa product_id -> total de envases PRONTOS disponíveis.
 * "Pronto" = bottling type 'normal', ativo, com quantity_available > 0.
 * Resolução product_id -> sku -> bottlings.product_ref (chave de junção interna).
 */
async function getReadyBottlingsByProduct (productIds) {
  const ids = [...new Set((productIds || []).filter(Boolean).map(Number))]
  if (ids.length === 0) return {}

  // IMPORTANTE: juntar products→bottlings DIRETO. Passar por order_items causaria
  // fan-out (o produto multiplicaria o estoque pelo nº de itens de pedido dele).
  const rows = await db('products as p')
    .join('bottlings as b', 'b.product_ref', 'p.sku')
    .whereIn('p.id', ids)
    .where('b.type', 'normal')
    .where('b.active', true)
    .where('b.quantity_available', '>', 0)
    .whereNotNull('p.sku')
    .where('p.sku', '<>', '')
    .groupBy('p.id')
    .select('p.id as product_id')
    .sum('b.quantity_available as ready_available')
    .count('b.id as ready_lots')

  const map = {}
  for (const r of rows) {
    map[r.product_id] = {
      ready_available: parseInt(r.ready_available) || 0,
      ready_lots: parseInt(r.ready_lots) || 0,
    }
  }
  return map
}
exports.getReadyBottlingsByProduct = getReadyBottlingsByProduct

/**
 * Comissão de parceiro (Fase 2) — sincroniza o livro-razão quando o cupom do
 * pedido é anexado/trocado/removido FORA do create (via applyCoupon). Mantém no
 * máximo 1 linha por pedido (UNIQUE order_id): faz upsert se o cupom tem parceiro
 * e comissão > 0, senão apaga a linha (cupom removido ou sem parceiro). Chamado
 * só com pedido Pendente/Confirmado (pré-realização), por isso pode substituir.
 * Base = perfumes − desconto − cupom (SEM frete). @param conn trx ou db.
 */
/**
 * Status em que a comissão do parceiro NÃO existe (ainda) ou deixa de valer.
 *
 * `Pending` é pré-pedido: desde 13/11/2026, a pedido do cliente, a comissão só
 * passa a contar quando o pedido é CONFIRMADO — antes disso ela inflava o saldo
 * do parceiro com carrinho que podia nunca virar venda. Isto inverte a decisão
 * original ("conta ao criar"), de forma consciente.
 *
 * Os três terminais negativos derrubam a comissão. `Lost` entrou junto em
 * 13/11/2026: mercadoria perdida/avariada não virou venda, então também sai do
 * saldo — antes só `Cancelled` e `Abandoned` estornavam, e a perda ficava
 * pendurada no parceiro.
 *
 * ⚠️ NÃO confundir com o `NEG` do estoque, em updateStatus: lá `Lost` fica de
 * fora de propósito (mercadoria perdida não volta para a prateleira). São duas
 * listas porque são duas perguntas diferentes.
 */
const SEM_COMISSAO    = ['Pending']
const COMISSAO_PERDIDA = ['Cancelled', 'Abandoned', 'Lost']

async function syncOrderCommission (order, coupon, subtotal, couponDiscount, conn = db) {
  if (!coupon || !coupon.partner_id) {
    await conn('partner_commissions').where({ order_id: order.id }).del()
    return
  }

  // Pedido ainda Pendente: nenhuma comissão. Apaga uma eventual linha anterior
  // (pedido que regrediu de Confirmado para Pendente devolve o saldo).
  if (SEM_COMISSAO.includes(order.status)) {
    await conn('partner_commissions').where({ order_id: order.id }).del()
    return
  }

  const partner = await conn('partners').where({ id: coupon.partner_id }).first()
  const rate = coupon.commission_rate != null
    ? Number(coupon.commission_rate)
    : Number(partner?.default_commission_rate || 0)
  const base = Math.max(0, subtotal - Number(order.discount || 0) - couponDiscount)
  const amount = Math.round(base * rate) / 100

  if (rate <= 0 || amount <= 0) {
    await conn('partner_commissions').where({ order_id: order.id }).del()
    return
  }

  const existente = await conn('partner_commissions').where({ order_id: order.id }).first()

  // Competência = mês em que a comissão NASCEU, ou seja, o da confirmação do
  // pedido (decisão de 13/11/2026). Uma vez gravada, nunca se move: editar item
  // em dezembro não pode empurrar para dezembro a comissão de um pedido
  // confirmado em novembro, senão o fechamento do mês passado muda sozinho.
  const competence = existente?.competence || mesLocal() // YYYY-MM

  // Pedido já cancelado/perdido mantém a linha ESTORNADA. Sem isto, qualquer
  // recálculo (edição de item em pedido antigo, troca de cupom) ressuscitaria a
  // comissão de um pedido que não é mais venda.
  const estornado = COMISSAO_PERDIDA.includes(order.status) || existente?.status === 'estornado'

  await conn('partner_commissions')
    .insert({
      partner_id: coupon.partner_id,
      coupon_id: coupon.id,
      order_id: order.id,
      base_amount: base,
      rate,
      amount,
      status: estornado ? 'estornado' : 'aprovado',
      competence,
      reversed_at: estornado ? (existente?.reversed_at || conn.fn.now()) : null,
      reversal_reason: estornado ? (existente?.reversal_reason || 'Pedido sem venda') : null,
      updated_at: conn.fn.now(),
    })
    .onConflict('order_id')
    // `competence` fica FORA do merge de propósito: ela é do nascimento da linha.
    .merge(['partner_id', 'coupon_id', 'base_amount', 'rate', 'amount',
            'status', 'reversed_at', 'reversal_reason', 'updated_at'])
}

/**
 * Calcula o desconto de um cupom sobre uma lista de itens do pedido.
 *
 * ── CASCATA (14/11/2026, pedido do cliente) ───────────────────────────────
 * O cupom percentual incide sobre o subtotal JÁ DESCONTADO, não sobre o cheio.
 * O anúncio é "5% no Pix + 3% no cupom": aplica-se o Pix primeiro e os 3% sobre
 * o valor que sobrou — é assim que o varejo acumula desconto, e é o que o dono
 * comunica ao comprador.
 *
 * Em R$ 200: antes 5% + 3% = R$ 16,00 (8% cheios); agora 10,00 + 3% de 190,00 =
 * R$ 15,70. A diferença é a favor da loja e é o comportamento combinado.
 *
 * `descontosAntes` é o `orders.discount` já gravado, que carrega TUDO que veio
 * antes: o desconto do Pix, o desconto por volume, o Desc./item e o que o dono
 * digitou à mão. Por isso o Pix precisa ser aplicado ANTES desta conta — ver a
 * ordem em create() e em recalcOrderCommission().
 *
 * Só os tipos PERCENTUAIS entram na cascata. `Fixed Amount` é um valor em reais
 * (não há sobre o que incidir) e `Buy X Get Y` dá itens grátis, cujo valor não
 * muda porque houve desconto antes.
 *
 * NÃO valida min_order_value nem incrementa uso — isso fica em applyCoupon/create.
 */
function computeCouponDiscount (coupon, items, descontosAntes = 0) {
  const subtotal = items.reduce((s, i) => s + parseFloat(i.unit_price || 0) * parseInt(i.quantity || 0), 0)
  // Base da cascata: nunca negativa, nunca maior que o subtotal.
  const base = Math.max(0, subtotal - Math.max(0, Number(descontosAntes) || 0))
  const minOrderValue = parseFloat(coupon.min_order_value || 0)
  switch (coupon.type) {
    case 'Percentage':
      return (base * coupon.discount_value) / 100
    case 'Fixed Amount':
      return parseFloat(coupon.discount_value)
    case 'Progressive': {
      // O mínimo do cupom continua medido no subtotal CHEIO (é a régua de
      // "pedido grande o bastante"); só o percentual incide sobre a base.
      const excessAmount = Math.max(0, subtotal - minOrderValue)
      const excessoNaBase = Math.min(excessAmount, base)
      return (excessoNaBase * coupon.discount_value) / 100
    }
    case 'Buy X Get Y': {
      const totalQty = items.reduce((s, i) => s + parseInt(i.quantity || 0), 0)
      if (totalQty >= coupon.min_items) {
        const free   = Math.floor(totalQty / coupon.min_items) * coupon.free_items
        const avgPrc = totalQty > 0 ? subtotal / totalQty : 0
        return free * avgPrc
      }
      return 0
    }
    default:
      return 0
  }
}

/**
 * Recalcula desconto de cupom + comissão de parceiro de um pedido a partir dos
 * itens atuais. Chamado após editar/adicionar/remover itens (GAP G2) para manter
 * o total exibido e a base da comissão coerentes. Subtotal = unit_price × qtd,
 * SEM item_discount (mesma regra do resumo e da tela de detalhes).
 */
async function recalcOrderCommission (orderId, conn = db) {
  const order = await conn('orders').where({ id: orderId }).first()
  if (!order) return
  const items    = await conn('order_items').where({ order_id: orderId })
  const subtotal = items.reduce((s, i) => s + parseFloat(i.unit_price || 0) * parseInt(i.quantity || 0), 0)

  let coupon = null
  let couponDiscount = 0
  if (order.coupon_id) {
    coupon = await conn('coupons').where({ id: order.coupon_id }).first()
    if (coupon) {
      // Cascata: o cupom incide sobre o subtotal menos o `discount` já gravado
      // (Pix + volume + Desc./item + manual). Todo chamador roda
      // `ajustaDescontoPix` ANTES deste recálculo, então o Pix já está aqui.
      couponDiscount = computeCouponDiscount(coupon, items, order.discount)
      await conn('orders').where({ id: orderId })
        .update({ coupon_discount: couponDiscount, updated_at: conn.fn.now() })
    }
  }

  await syncOrderCommission(order, coupon, subtotal, couponDiscount, conn)
}

/**
 * Mantém o "Desc./item" dentro do desconto do pedido quando um item muda.
 *
 * Desde 14/09/2026 o Desc./item ABATE do total: a tela de Vendas soma
 * Σ(item_discount × qtd) no `orders.discount` ao criar o pedido, porque o total
 * autoritativo é Σ(preço × qtd) − discount − cupom + frete e não conhece
 * item_discount (que segue gravado no item como anotação da linha).
 *
 * Por isso toda mudança de item DEPOIS da criação precisa mexer no discount pelo
 * mesmo delta. Sem isso o abatimento fica órfão: remover um item com desconto
 * deixaria o pedido descontando algo que não está mais lá, e editar o desconto
 * não teria efeito nenhum no total.
 *
 * Sempre antes de `recalcOrderCommission` — a base da comissão é
 * "perfumes − desconto − cupom" e lê o discount já gravado.
 */
async function ajustaDescontoDoItem (orderId, delta, conn = db) {
  const ajuste = Math.round(((Number(delta) || 0) + Number.EPSILON) * 100) / 100
  if (ajuste === 0) return
  const order = await conn('orders').where({ id: orderId }).first()
  if (!order) return
  // GREATEST(0, …) em JS: desconto de pedido nunca fica negativo.
  const novo = Math.max(0, Math.round((parseFloat(order.discount || 0) + ajuste) * 100) / 100)
  await conn('orders').where({ id: orderId })
    .update({ discount: novo, updated_at: conn.fn.now() })
}

/** Quanto aquele item representa hoje dentro do desconto do pedido. */
const descontoDoItem = item =>
  (parseFloat(item?.item_discount) || 0) * (parseInt(item?.quantity) || 0)

/**
 * Mantém o desconto do Pix dentro do desconto do pedido.
 *
 * Mesma mecânica do `ajustaDescontoDoItem` acima, e pelo mesmo motivo: o total
 * autoritativo é Σ(preço × qtd) − discount − cupom + frete, e existem SEIS
 * cópias dessa fórmula no sistema (reports topCustomers e balancete, vendas.js
 * em quatro pontos, pedidos-antigos.js). Somar uma parcela nova obrigaria a
 * acertar todas; entrando por dentro do `discount`, nenhuma muda — e a base da
 * comissão do parceiro (perfumes − desconto − cupom) já cai sozinha, que é a
 * regra decidida com o cliente em 12/11/2026.
 *
 * `orders.pix_discount` guarda só QUANTO do desconto é Pix, para o resumo
 * conseguir escrever a linha discriminada. Quem somar essa coluna no total
 * conta duas vezes.
 *
 * Idempotente e auto-corretivo: recalcula o alvo e move o `discount` pelo
 * DELTA contra o que já estava gravado. Pode ser chamado quantas vezes quiser,
 * em qualquer ordem, inclusive quando nada mudou.
 *
 * Sempre ANTES de `recalcOrderCommission` — a base da comissão lê o `discount`
 * já gravado.
 */
async function ajustaDescontoPix (orderId, conn = db) {
  const order = await conn('orders').where({ id: orderId }).first()
  if (!order) return

  const par = await conn('parameters').where({ key: 'pix_discount_pct' }).first()
  const pct = Math.max(0, parseFloat(par?.value || 0) || 0)

  const items = await conn('order_items').where({ order_id: orderId })
  const subtotal = items.reduce(
    (s, i) => s + parseFloat(i.unit_price || 0) * parseInt(i.quantity || 0), 0)

  // Só o Pix desconta. Qualquer outra forma (ou nenhuma) zera a parcela — é o
  // que faz trocar Pix → Cartão devolver o desconto sozinho.
  const ehPix = String(order.payment_method || '').trim().toLowerCase() === 'pix'
  const alvo  = ehPix && pct > 0
    ? Math.round(subtotal * pct) / 100
    : 0

  const atual = parseFloat(order.pix_discount || 0)
  const delta = Math.round((alvo - atual) * 100) / 100
  if (delta === 0) return

  const novoDesconto = Math.max(0, Math.round((parseFloat(order.discount || 0) + delta) * 100) / 100)
  await conn('orders').where({ id: orderId }).update({
    discount: novoDesconto,
    pix_discount: alvo,
    updated_at: conn.fn.now(),
  })
}
exports.ajustaDescontoPix = ajustaDescontoPix

// Reaproveitados pelo pedido pago que vem da loja WordPress
// (`catalogController.storeOrder`). São exportados DE PROPÓSITO em vez de
// copiados: já houve uma divergência quando `create()` tinha a sua própria
// cópia da conta do cupom — pedido novo e pedido editado davam totais
// diferentes. Quem calcular cupom ou comissão passa por aqui.
exports.computeCouponDiscount = computeCouponDiscount
exports.syncOrderCommission   = syncOrderCommission

/**
 * ③ Fila de produção: pedidos CONFIRMADOS (aguardando) e EM PRODUÇÃO (em
 * andamento), do mais antigo ao mais recente, já com seus itens (perfumes) e o
 * saldo de envases prontos por produto — para acompanhar produção sem abrir
 * pedido por pedido. Ao avançar de Confirmado p/ Em Produção o pedido continua
 * na fila (antes sumia porque o filtro era só 'Confirmed').
 */
exports.productionQueue = async (req, res) => {
  try {
    const orders = await db('orders')
      .leftJoin('customers', 'orders.customer_id', 'customers.id')
      .whereIn('orders.status', ['Confirmed', 'In Production'])
      .orderBy('orders.created_at', 'asc') // mais antigo primeiro
      .select(
        'orders.id', 'orders.code', 'orders.status', 'orders.created_at',
        'orders.channel', 'orders.notes',
        'customers.name as customer_name', 'customers.phone as customer_phone'
      )

    if (orders.length === 0) return res.json({ data: [] })

    const orderIds = orders.map(o => o.id)
    const items = await db('order_items')
      .leftJoin('products', 'order_items.product_id', 'products.id')
      .whereIn('order_items.order_id', orderIds)
      .whereNotNull('order_items.product_id') // só itens "ricos" (perfumes)
      .select(
        'order_items.id', 'order_items.order_id', 'order_items.product_id',
        'order_items.product_name', 'order_items.volume_ml',
        'order_items.quantity', 'order_items.unit_price',
        'products.commercial_name', 'products.inspiration_brand', 'products.inspiration_name',
        // `order_items.product_name` acima e um INSTANTANEO gravado no pedido, e
        // em 2.619 dos 3.654 envases ele guarda o nome COMERCIAL. A etiqueta pede
        // o nome do PROJETO, entao ele vem explicito daqui — sem isto o Excel de
        // etiquetas da Fila imprimia o comercial em 72% das linhas.
        'products.project_name'
      )

    // Envases já vinculados por item (quanto do pedido já foi atendido)
    const itemIds = items.map(i => i.id)
    const links = itemIds.length > 0
      ? await db('order_item_bottlings')
          .whereIn('order_item_id', itemIds)
          .groupBy('order_item_id')
          .select('order_item_id')
          .sum('quantity as linked_quantity')
      : []
    const linkedByItem = Object.fromEntries(
      links.map(l => [l.order_item_id, parseInt(l.linked_quantity) || 0])
    )

    // Vínculos detalhados por item (p/ exibir e remover direto na fila).
    // `product_ref`/`product_name` vêm junto porque a etiqueta do envase resolve
    // nome e inspiração pelo projeto, e o envase só guarda o SKU.
    const detailLinks = itemIds.length > 0
      ? await db('order_item_bottlings as oib')
          .join('bottlings as b', 'b.id', 'oib.bottling_id')
          .whereIn('oib.order_item_id', itemIds)
          .select('oib.id', 'oib.order_item_id', 'oib.bottling_id', 'oib.quantity',
                  'b.bottling_code', 'b.volume_ml', 'b.quantity_available',
                  'b.product_ref', 'b.product_name')
      : []

    // Lote(s) de origem de cada envase vinculado — a coluna "Lote" da etiqueta sai
    // daqui (`reduced_lot_number`, exibido como "Lote 001"). Consulta separada de
    // propósito: juntar `bottling_batches` no SELECT acima multiplicaria a linha do
    // vínculo pelo número de lotes do envase.
    const bottlingIds = [...new Set(detailLinks.map(l => l.bottling_id))]
    const batchRows = bottlingIds.length > 0
      ? await db('bottling_batches as bb')
          .join('batches as ba', 'ba.id', 'bb.batch_id')
          .whereIn('bb.bottling_id', bottlingIds)
          .select('bb.bottling_id', 'ba.id as batch_id', 'ba.batch_code', 'ba.reduced_lot_number')
      : []
    const batchesByBottling = {}
    for (const b of batchRows) { (batchesByBottling[b.bottling_id] ||= []).push(b) }

    const linksListByItem = {}
    for (const l of detailLinks) {
      l.batches = batchesByBottling[l.bottling_id] || []
      ;(linksListByItem[l.order_item_id] ||= []).push(l)
    }

    // Envases candidatos por produto (normal, ativo, com saldo) p/ vincular na fila
    const prodIds = [...new Set(items.map(i => i.product_id).filter(Boolean))]
    const candRows = prodIds.length > 0
      ? await db('products as p')
          .join('bottlings as b', 'b.product_ref', 'p.sku')
          .whereIn('p.id', prodIds)
          .where('b.type', 'normal').where('b.active', true).where('b.quantity_available', '>', 0)
          .whereNotNull('p.sku').where('p.sku', '<>', '')
          .select('p.id as product_id', 'b.id', 'b.bottling_code', 'b.volume_ml', 'b.quantity_available')
      : []
    const candByProduct = {}
    for (const c of candRows) { (candByProduct[c.product_id] ||= []).push(c) }

    const readyByProduct = await getReadyBottlingsByProduct(items.map(i => i.product_id))

    const itemsByOrder = {}
    for (const it of items) {
      const linked = linkedByItem[it.id] || 0
      const ready = readyByProduct[it.product_id] || { ready_available: 0, ready_lots: 0 }
      const enriched = {
        ...it,
        linked_quantity: linked,
        pending_quantity: Math.max(0, parseInt(it.quantity) - linked),
        ready_available: ready.ready_available,
        ready_lots: ready.ready_lots,
        bottling_links: linksListByItem[it.id] || [],
        available_bottlings: candByProduct[it.product_id] || [],
      }
      ;(itemsByOrder[it.order_id] ||= []).push(enriched)
    }

    const data = orders.map(o => ({ ...o, items: itemsByOrder[o.id] || [] }))
    res.json({ data })
  } catch (error) {
    console.error('Error building production queue:', error)
    res.status(500).json({ error: 'Failed to build production queue' })
  }
}

/**
 * Lista todos os pedidos com paginação
 */
exports.list = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 50
    const offset = (page - 1) * limit

    const { status, customer_id, is_legacy } = req.query

    let query = db('orders')
      .leftJoin('customers', 'orders.customer_id', 'customers.id')
      .select(
        'orders.*',
        'customers.name as customer_name',
        'customers.email as customer_email'
      )

    if (status) {
      query = query.where('orders.status', status)
    }

    if (customer_id) {
      query = query.where('orders.customer_id', customer_id)
    }

    // Pedidos antigos vivem na mesma tabela, separados só por flag. Sem o filtro
    // explícito a tela de Pedidos/Vendas mostraria o histórico importado no meio
    // da operação do dia a dia.
    if (is_legacy !== undefined) {
      query = query.where('orders.is_legacy', String(is_legacy) === 'true')
    }

    const orders = await query
      .orderBy('orders.created_at', 'desc')
      .limit(limit)
      .offset(offset)

    // Subtotal dos itens junto da lista. Sem isto a tela só consegue montar o
    // total depois de expandir a linha (que é quando ela busca os itens), e o
    // pedido aparece sem valor nenhum na listagem — foi a queixa do cliente em
    // Pedidos Antigos. Uma query só, limitada à página que acabou de sair.
    if (orders.length > 0) {
      const somas = await db('order_items')
        .whereIn('order_id', orders.map(o => o.id))
        .groupBy('order_id')
        .select('order_id')
        .select(db.raw('SUM(quantity * COALESCE(unit_price, 0)) AS subtotal'))
        .select(db.raw('COUNT(*) AS itens'))
      const porPedido = Object.fromEntries(somas.map(r => [r.order_id, r]))
      for (const o of orders) {
        const s = porPedido[o.id]
        o.items_subtotal = s ? Number(s.subtotal) || 0 : 0
        o.items_count    = s ? Number(s.itens) || 0 : 0
      }
    }

    let countQuery = db('orders')
    if (status) countQuery = countQuery.where('orders.status', status)
    if (customer_id) countQuery = countQuery.where('orders.customer_id', customer_id)
    if (is_legacy !== undefined) countQuery = countQuery.where('orders.is_legacy', String(is_legacy) === 'true')
    const [{ total }] = await countQuery.count('* as total')

    res.json({
      data: orders,
      pagination: {
        page,
        limit,
        total: parseInt(total),
        totalPages: Math.ceil(total / limit)
      }
    })
  } catch (error) {
    console.error('Error listing orders:', error)
    res.status(500).json({ error: 'Failed to list orders' })
  }
}

/**
 * Busca um pedido por ID com itens
 */
exports.getById = async (req, res) => {
  try {
    const { id } = req.params

    const order = await db('orders')
      .leftJoin('customers', 'orders.customer_id', 'customers.id')
      .leftJoin('coupons', 'orders.coupon_id', 'coupons.id')
      .where('orders.id', id)
      .select(
        'orders.*',
        'customers.name as customer_name',
        'customers.email as customer_email',
        'customers.phone as customer_phone',
        'coupons.code as coupon_code',
        'coupons.description as coupon_description'
      )
      .first()

    if (!order) {
      return res.status(404).json({ error: 'Order not found' })
    }

    // Buscar itens do pedido
    const items = await db('order_items')
      .leftJoin('products', 'order_items.product_id', 'products.id')
      .where('order_items.order_id', id)
      .select(
        'order_items.*',
        'products.project_name',
        'products.commercial_name as product_commercial_name',
        'products.inspiration_brand',
        'products.inspiration_name'
      )

    // Carregar vínculos de envase por item (junction table)
    const itemIds = items.map(i => i.id)
    const bottlingLinks = itemIds.length > 0
      ? await db('order_item_bottlings as oib')
          .join('bottlings as b', 'b.id', 'oib.bottling_id')
          .whereIn('oib.order_item_id', itemIds)
          .select(
            'oib.id', 'oib.order_item_id', 'oib.bottling_id', 'oib.quantity',
            'b.bottling_code', 'b.volume_ml', 'b.product_name', 'b.quantity_available'
          )
      : []

    const linksByItem = {}
    for (const l of bottlingLinks) {
      if (!linksByItem[l.order_item_id]) linksByItem[l.order_item_id] = []
      linksByItem[l.order_item_id].push(l)
    }
    // ④ Envases prontos disponíveis por produto (só aparece na UI se > 0)
    const readyByProduct = await getReadyBottlingsByProduct(items.map(i => i.product_id))
    order.items = items.map(i => ({
      ...i,
      bottling_links: linksByItem[i.id] || [],
      linked_quantity: (linksByItem[i.id] || []).reduce((s, l) => s + parseInt(l.quantity), 0),
      ready_available: (readyByProduct[i.product_id] || {}).ready_available || 0,
      ready_lots: (readyByProduct[i.product_id] || {}).ready_lots || 0,
    }))

    res.json(order)
  } catch (error) {
    console.error('Error getting order:', error)
    res.status(500).json({ error: 'Failed to get order' })
  }
}

/**
 * Cria um novo pedido com motor de decisão automática
 */
exports.create = async (req, res) => {
  const trx = await db.transaction()

  try {
    const {
      customer_id,
      items,
      discount = 0,
      shipping = 0,
      freight_type = null,
      notes = '',
      channel = '',
      coupon_code = null,
      // Forma de pagamento já na criação: é ela que liga o desconto do Pix, e o
      // resumo para o comprador sai logo depois de criar o pedido. Opcional —
      // pedido sem forma definida continua funcionando como sempre.
      payment_method = null
    } = req.body

    // Validações básicas
    if (!customer_id || !items || items.length === 0) {
      await trx.rollback()
      return res.status(400).json({ 
        error: 'customer_id and items are required' 
      })
    }

    // Verificar cupom se fornecido
    let coupon = null
    let couponDiscount = 0

    if (coupon_code) {
      coupon = await trx('coupons')
        .where({ code: coupon_code, active: true })
        .where('valid_from', '<=', trx.fn.now())
        .where(function() {
          this.whereNull('valid_until').orWhere('valid_until', '>=', trx.fn.now())
        })
        .first()

      if (!coupon) {
        await trx.rollback()
        return res.status(400).json({ error: 'Invalid or expired coupon' })
      }

      // Verificar limite de usos
      if (coupon.max_uses && coupon.current_uses >= coupon.max_uses) {
        await trx.rollback()
        return res.status(400).json({ error: 'Coupon usage limit reached' })
      }
    }

    // Criar pedido
    const [order] = await trx('orders')
      .insert({
        customer_id,
        code: `ORD-${Date.now()}`,
        status: 'Pending',
        channel,
        discount,
        shipping,
        freight_type: freight_type ? String(freight_type).trim() : null,
        notes,
        coupon_id: coupon?.id || null,
        payment_method: payment_method ? String(payment_method).trim() : null
      })
      .returning('*')

    // Processar cada item com o motor de decisão
    const processedItems = []

    for (const item of items) {
      const { product_id, volume_ml, quantity, unit_price, item_discount = 0, packaging_type_id = null } = item

      // Executar motor de decisão
      const decision = await orderDecisionEngine.executeDecision({
        product_id,
        volume_ml,
        quantity
      })

      // Criar item do pedido
      const [orderItem] = await trx('order_items')
        .insert({
          order_id: order.id,
          product_id,
          product_name: item.product_name || '',
          product_ref: item.product_ref || '',
          volume_ml,
          quantity,
          unit_price,
          packaging_type_id: packaging_type_id ? parseInt(packaging_type_id) : null,
          item_discount: parseFloat(item_discount) || 0,
          decision_status: decision.status,
          estimated_days: decision.estimatedDays,
          decision_notes: decision.notes
        })
        .returning('*')

      // Criar ordens automáticas (dentro da mesma trx para o FK order_id funcionar)
      const automaticOrders = await orderDecisionEngine.createAutomaticOrders(
        order.id,
        orderItem.id,
        decision.actions,
        trx
      )

      processedItems.push({
        ...orderItem,
        decision,
        automaticOrders
      })
    }

    // Calcular prazo do pedido (maior prazo entre os itens)
    const deadline = orderDecisionEngine.calculateOrderDeadline(processedItems)

    // Calcular desconto do cupom
    if (coupon) {
      const subtotal = processedItems.reduce(
        (sum, item) => sum + (item.unit_price * item.quantity),
        0
      )

      // Gap #4: validar valor mínimo do pedido
      const minOrderValue = parseFloat(coupon.min_order_value || 0)
      if (minOrderValue > 0 && subtotal < minOrderValue) {
        await trx.rollback()
        return res.status(400).json({ error: `Valor mínimo do pedido para este cupom: R$ ${minOrderValue.toFixed(2)}` })
      }

      // ⚠️ ORDEM: o desconto do Pix entra ANTES do cupom, porque o cupom é
      // calculado em cascata sobre o que sobrou (ver computeCouponDiscount).
      // Era aqui que o pedido NOVO discordava do pedido EDITADO: este bloco
      // tinha uma cópia própria da conta do cupom, enquanto edição e applyCoupon
      // usavam o helper. Agora os três passam pelo mesmo lugar.
      await ajustaDescontoPix(order.id, trx)
      const pedidoComPix = await trx('orders').where({ id: order.id }).first()

      couponDiscount = computeCouponDiscount(
        coupon,
        processedItems,
        pedidoComPix?.discount ?? discount
      )

      // Atualizar uso do cupom
      await trx('coupons')
        .where({ id: coupon.id })
        .increment('current_uses', 1)

      // ── Comissão de parceiro (Fase 2) ────────────────────────────────────
      // Se o cupom pertence a um parceiro, credita a comissão no livro-razão
      // (mesmo helper usado pelo applyCoupon, dentro da trx). Estorno no cancelamento.
      await syncOrderCommission(order, coupon, subtotal, couponDiscount, trx)
    }

    // Atualizar pedido com prazo e desconto do cupom
    await trx('orders')
      .where({ id: order.id })
      .update({
        estimated_days: deadline.estimatedDays,
        estimated_delivery: deadline.estimatedDelivery,
        coupon_discount: couponDiscount
      })

    // Desconto do Pix: só tem efeito se a tela mandou `payment_method: 'Pix'` e
    // o parâmetro estiver acima de zero. O pedido nasce Pendente, então nenhuma
    // comissão é criada aqui (ela só passa a existir na confirmação).
    //
    // Chamado de novo aqui de propósito: no caminho COM cupom ele já rodou lá
    // em cima (o cupom precisa enxergar o Pix para a cascata), e aqui vira
    // no-op porque é idempotente — move o `discount` pelo delta, que já é zero.
    // Sem cupom, esta é a única chamada.
    await ajustaDescontoPix(order.id, trx)

    await activityLogger.log('order_created', 'order', order.id, {
      description: `Pedido ${order.code} criado com ${processedItems.length} item(ns)`,
    })

    await trx.commit()

    events.broadcast('orders-changed', { id: order.id, action: 'created' })

    res.status(201).json({
      order: {
        ...order,
        estimated_days: deadline.estimatedDays,
        estimated_delivery: deadline.estimatedDelivery,
        coupon_discount: couponDiscount
      },
      items: processedItems
    })
  } catch (error) {
    await trx.rollback()
    console.error('Error creating order:', error)
    res.status(500).json({ error: 'Failed to create order' })
  }
}

/**
 * Verifica brindes duplicados antes de criar pedido (PROMPT #3)
 */
exports.checkGifts = async (req, res) => {
  try {
    const { customer_id, gifts } = req.body
    
    if (!customer_id || !gifts || !Array.isArray(gifts)) {
      return res.status(400).json({ 
        error: 'customer_id e gifts (array) são obrigatórios' 
      })
    }
    
    const giftChecks = []
    
    for (const giftName of gifts) {
      const check = await checkGiftDuplication(customer_id, giftName)
      giftChecks.push({
        gift_name: giftName,
        ...check
      })
    }
    
    const duplicates = giftChecks.filter(check => check.isDuplicate)
    
    res.json({
      customer_id,
      total_gifts_checked: gifts.length,
      duplicates_found: duplicates.length,
      has_duplicates: duplicates.length > 0,
      checks: giftChecks,
      warnings: duplicates.map(dup => dup.warning)
    })
    
  } catch (error) {
    console.error('❌ Erro ao verificar brindes:', error)
    res.status(500).json({ error: error.message })
  }
}

/**
 * Atualiza status do pedido.
 * Ao confirmar: decrementa quantity_available dos envases vinculados.
 * Ao cancelar depois de confirmado: restaura o estoque dos envases.
 */
exports.updateStatus = async (req, res) => {
  try {
    const { id } = req.params
    const { status, discount, notes, cancellation_reason, loss_reason } = req.body

    const validStatuses = ['Pending', 'Confirmed', 'In Production', 'Ready', 'Shipped', 'Delivered', 'Cancelled', 'Lost', 'Abandoned']
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' })
    }

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })

    // ── Trava: cancelamento exige motivo (evita cancelar sem querer) ──
    if (status === 'Cancelled') {
      const reason = (cancellation_reason || '').trim()
      if (!reason) {
        return res.status(400).json({ error: 'Informe o motivo do cancelamento.' })
      }
    }

    // ── Trava: Perdido/Avariado exige observação (documenta a perda) ──
    if (status === 'Lost') {
      const obs = (loss_reason || '').trim()
      if (!obs) {
        return res.status(400).json({ error: 'Informe a observação da perda/avaria.' })
      }
    }

    // ── Trava: Carrinho abandonado só a partir de Pendente + exige motivo ──
    if (status === 'Abandoned') {
      if (order.status !== 'Pending') {
        return res.status(400).json({ error: 'Só é possível abandonar um pedido que está Pendente (carrinho).' })
      }
      const reason = (cancellation_reason || '').trim()
      if (!reason) {
        return res.status(400).json({ error: 'Informe o motivo do abandono do carrinho.' })
      }
    }

    // ── Trava: só pode marcar Pronto se todos os itens têm envases suficientes ──
    if (status === 'Ready') {
      const items = await db('order_items').where({ order_id: id }).whereNotNull('product_id')
      const itemIds = items.map(i => i.id)
      const links = itemIds.length > 0
        ? await db('order_item_bottlings').whereIn('order_item_id', itemIds)
            .groupBy('order_item_id')
            .select('order_item_id', db.raw('SUM(quantity) as total_linked'))
        : []
      const linkedMap = Object.fromEntries(links.map(l => [l.order_item_id, parseInt(l.total_linked)]))
      const incomplete = items.filter(i => (linkedMap[i.id] || 0) < parseInt(i.quantity))
      if (incomplete.length > 0) {
        return res.status(400).json({
          error: `Não é possível marcar como Pronto: ${incomplete.length} item(ns) sem envase(s) suficiente(s) vinculado(s).`
        })
      }
    }

    const updateData = { status, updated_at: db.fn.now() }
    if (discount !== undefined) updateData.discount = parseFloat(discount) || 0
    if (notes    !== undefined) updateData.notes    = notes
    // Guarda o motivo ao cancelar; limpa se o pedido for reaberto.
    // Motivo compartilhado por Cancelado e Carrinho abandonado (mesma coluna).
    if (status === 'Cancelled' || status === 'Abandoned') updateData.cancellation_reason = (cancellation_reason || '').trim()
    else if (order.status === 'Cancelled' || order.status === 'Abandoned') updateData.cancellation_reason = null

    // Guarda a FASE de origem do cancelamento, gateado pela TRANSIÇÃO (entrar em
    // Cancelled captura o status anterior; sair de Cancelled limpa). Não usar
    // `status === 'Cancelled'` puro: um re-cancel via API sobrescreveria a origem
    // com 'Cancelled'. Espelha a lógica entering/leaving dos brindes.
    if (status === 'Cancelled' && order.status !== 'Cancelled') {
      updateData.cancelled_from_status = order.status
    } else if (status !== 'Cancelled' && order.status === 'Cancelled') {
      updateData.cancelled_from_status = null
    }

    // Perdido/Avariado: grava observação + fase de origem na transição; limpa ao sair.
    // OBS: NÃO restaura estoque nem brindes (a mercadoria se perdeu) — por isso 'Lost'
    // fica fora dos blocos de restore mais abaixo, mantendo stock_decremented como está.
    if (status === 'Lost') updateData.loss_reason = (loss_reason || '').trim()
    else if (order.status === 'Lost') updateData.loss_reason = null

    if (status === 'Lost' && order.status !== 'Lost') {
      updateData.lost_from_status = order.status
    } else if (status !== 'Lost' && order.status === 'Lost') {
      updateData.lost_from_status = null
    }

    const [updated] = await db.transaction(async (trx) => {
      // ── Confirmação: debitar via junction table ──────────────────────────
      if (status === 'Confirmed' && !order.stock_decremented) {
        const itemIds = (await trx('order_items').where({ order_id: id }).select('id')).map(i => i.id)
        const links = itemIds.length > 0 ? await trx('order_item_bottlings').whereIn('order_item_id', itemIds) : []
        for (const link of links) {
          await trx.raw(
            'UPDATE bottlings SET quantity_available = GREATEST(0, quantity_available - ?) WHERE id = ?',
            [parseInt(link.quantity), link.bottling_id]
          )
        }
        updateData.stock_decremented = true
      }

      // ── Cancelamento, abandono ou regressão para Pendente: restaurar via junction ──
      if ((status === 'Cancelled' || status === 'Pending' || status === 'Abandoned') && order.stock_decremented) {
        const itemIds = (await trx('order_items').where({ order_id: id }).select('id')).map(i => i.id)
        const links = itemIds.length > 0 ? await trx('order_item_bottlings').whereIn('order_item_id', itemIds) : []
        for (const link of links) {
          await trx('bottlings').where({ id: link.bottling_id }).increment('quantity_available', parseInt(link.quantity))
        }
        updateData.stock_decremented = false
      }

      // ── Brindes: estoque é debitado no momento em que o brinde é adicionado
      //    (orderGiftsController.create), independente de stock_decremented.
      //    Ao CANCELAR, devolver o estoque dos brindes; ao REABRIR (sair de
      //    Cancelado), debitar de novo. Gateado pela transição de status para
      //    ser idempotente (não restaura/debita duas vezes num re-cancel). ──
      // Cancelado e Carrinho abandonado devolvem estoque de brinde e estornam
      // comissão do mesmo jeito. Gateado pela transição (idempotente): entrar em
      // qualquer um dos dois restaura; sair para um status "vivo" reverte.
      const NEG = ['Cancelled', 'Abandoned']
      const enteringCancelled = NEG.includes(status) && !NEG.includes(order.status)
      const leavingCancelled  = NEG.includes(order.status) && !NEG.includes(status)
      if (enteringCancelled || leavingCancelled) {
        const gifts = await trx('order_gifts').where({ order_id: id }).select('bottling_id', 'quantity')
        for (const g of gifts) {
          if (enteringCancelled) {
            await trx('bottlings').where({ id: g.bottling_id }).increment('quantity_available', parseInt(g.quantity))
          } else {
            await trx.raw(
              'UPDATE bottlings SET quantity_available = GREATEST(0, quantity_available - ?) WHERE id = ?',
              [parseInt(g.quantity), g.bottling_id]
            )
          }
        }

      }

      // ── Comissão de parceiro ────────────────────────────────────────────
      // Bloco PRÓPRIO, separado do estoque acima de propósito: as duas regras
      // discordam sobre `Lost`. Mercadoria perdida não volta para a prateleira
      // (fica fora do NEG do estoque), mas também não é venda — então estorna a
      // comissão. Juntar as duas listas quebraria uma das duas regras.
      //
      // Gateado pela TRANSIÇÃO, como o resto: idempotente num re-cancel.
      const entrandoSemVenda = COMISSAO_PERDIDA.includes(status) && !COMISSAO_PERDIDA.includes(order.status)
      const saindoParaVenda  = COMISSAO_PERDIDA.includes(order.status) && !COMISSAO_PERDIDA.includes(status)

      if (entrandoSemVenda) {
        const motivoPadrao = status === 'Lost' ? 'Pedido perdido/avariado' : 'Pedido cancelado'
        await trx('partner_commissions').where({ order_id: id, status: 'aprovado' }).update({
          status: 'estornado',
          reversed_at: trx.fn.now(),
          reversal_reason: ((status === 'Lost' ? loss_reason : cancellation_reason) || motivoPadrao).trim(),
          updated_at: trx.fn.now(),
        })
      } else if (saindoParaVenda && !SEM_COMISSAO.includes(status)) {
        // Reabriu para um status vivo: a comissão volta a valer.
        await trx('partner_commissions').where({ order_id: id, status: 'estornado' }).update({
          status: 'aprovado',
          reversed_at: null,
          reversal_reason: null,
          updated_at: trx.fn.now(),
        })
      }

      return trx('orders').where({ id }).update(updateData).returning('*')
    })

    // ── Nascimento e morte da comissão por confirmação (13/11/2026) ────────
    // A comissão agora só existe a partir de Confirmado, então é a TRANSIÇÃO de
    // Pendente que a cria — e a volta para Pendente que a apaga. Fora da
    // transação acima porque `recalcOrderCommission` abre a sua própria leitura
    // do pedido, e aqui ele já está com o status novo gravado.
    const saiuDePendente   = order.status === 'Pending' && status !== 'Pending'
    const voltouAPendente  = order.status !== 'Pending' && status === 'Pending'
    if (saiuDePendente || voltouAPendente) {
      await recalcOrderCommission(parseInt(id))
    }

    await activityLogger.log('order_updated', 'order', id, {
      description: `Status do pedido alterado para: ${status}`,
    })

    events.broadcast('orders-changed', { id: parseInt(id), status })

    res.json(updated)
  } catch (error) {
    console.error('Error updating order status:', error)
    res.status(500).json({ error: 'Failed to update order status' })
  }
}

/**
 * GET /api/orders/:id/history — linha do tempo das fases do pedido.
 *
 * Pedido do cliente (vídeo de 10/10/2026): "a data que vem aqui é a data que eu
 * lancei o pedido... só que em nenhum momento eu tenho a data que foi confirmado,
 * nem a data que foi pra produção, nem a data pronto... um historicozinho de tudo
 * que aconteceu nesse pedido, inclusive quando ele voltar a etapas".
 *
 * NÃO precisou de tabela nova: todo `updateStatus` já gravava em `activity_logs`
 * desde 29/08 (781 trocas em 184 pedidos, medido em 11/10). O custo disso é que o
 * status alvo mora DENTRO da descrição em português, então aqui tem parse de
 * string — o formato é gravado por este mesmo controller, logo é estável, mas se
 * alguém mudar o texto do log tem que mudar o regex junto.
 *
 * O status ANTERIOR não é gravado: "voltou etapa" é deduzido comparando a posição
 * na escada abaixo com a do evento anterior da própria linha do tempo.
 */
const ESCADA_STATUS = ['Pending', 'Confirmed', 'In Production', 'Ready', 'Shipped', 'Delivered']
const RX_STATUS_LOG = /Status do pedido alterado para:\s*(.+?)\s*$/

exports.history = async (req, res) => {
  try {
    const id = parseInt(req.params.id)
    const order = await db('orders').where({ id })
      .select('id', 'code', 'status', 'created_at').first()
    if (!order) return res.status(404).json({ error: 'Pedido não encontrado' })

    const logs = await db('activity_logs')
      .where({ entity_type: 'order', entity_id: id })
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')          // desempate: trocas no mesmo segundo acontecem
      .select('id', 'activity_type', 'description', 'operator', 'created_at')

    // A criação não vem do log: `orders.created_at` existe em TODO pedido,
    // inclusive nos 1.014 importados, enquanto `order_created` só existe para os
    // criados depois que o logger entrou.
    const timeline = [{
      status: 'Pending',
      label: 'Pedido lançado',
      at: order.created_at,
      voltou: false,
      origem: 'order',
    }]

    for (const l of logs) {
      const m = RX_STATUS_LOG.exec(l.description || '')
      if (!m) continue
      const status = m[1]
      const anterior = timeline[timeline.length - 1].status
      // Regravar o mesmo status não é evento: a tela mostraria duas linhas
      // idênticas. Acontece de verdade logo após a criação, porque o pedido
      // nasce Pending e um "salvar" sem mudar fase loga Pending de novo.
      if (status === anterior) continue
      const iNovo = ESCADA_STATUS.indexOf(status)
      const iAnt  = ESCADA_STATUS.indexOf(anterior)
      timeline.push({
        status,
        label: 'Status alterado',
        at: l.created_at,
        // Só é "voltou" dentro da escada: ir para Cancelled/Lost/Abandoned
        // (fora dela, índice -1) é saída, não retrocesso.
        voltou: iNovo >= 0 && iAnt >= 0 && iNovo < iAnt,
        operator: l.operator,
        origem: 'log',
      })
    }

    // Quando o relógio dos 4 dias úteis começou a contar: a ÚLTIMA entrada em
    // Confirmed. Ele reconfirma depois de voltar etapas para ajustar o pedido, e
    // disse que o prazo deve valer a partir daí, não da primeira confirmação.
    const confirmacoes = timeline.filter(t => t.status === 'Confirmed')
    const ultimaConfirmacao = confirmacoes.length > 0
      ? confirmacoes[confirmacoes.length - 1].at
      : null

    res.json({
      order_id: order.id,
      code: order.code,
      status_atual: order.status,
      timeline,
      // Os dois servem para a tela dizer "reconfirmado 2x" sem recontar.
      confirmacoes: confirmacoes.length,
      confirmado_em: ultimaConfirmacao,
      voltas: timeline.filter(t => t.voltou).length,
      // Antes de 29/08/2026 não havia log de status: pedido mais antigo que isso
      // mostra só o lançamento. A tela avisa em vez de fingir que nada aconteceu.
      sem_trilha: timeline.length === 1,
    })
  } catch (error) {
    console.error('Error building order history:', error)
    res.status(500).json({ error: 'Failed to build order history' })
  }
}

/**
 * Busca ordens automáticas de um pedido
 */
exports.getAutomaticOrders = async (req, res) => {
  try {
    const { id } = req.params

    const [productionOrders, bottlingOrders, purchaseOrders] = await Promise.all([
      db('production_orders')
        .leftJoin('formulas', 'production_orders.formula_id', 'formulas.id')
        .leftJoin('products', 'formulas.product_id', 'products.id')
        .where('production_orders.order_id', id)
        .select('production_orders.*', 'products.project_name as product_name'),

      db('bottling_orders')
        .leftJoin('products', 'bottling_orders.product_id', 'products.id')
        .leftJoin('batches', 'bottling_orders.batch_id', 'batches.id')
        .where('bottling_orders.order_id', id)
        .select('bottling_orders.*', 'products.project_name as product_name', 'batches.batch_code as batch_code'),

      db('purchase_orders')
        .leftJoin('supplies', 'purchase_orders.supply_id', 'supplies.id')
        .leftJoin('suppliers', 'purchase_orders.supplier_id', 'suppliers.id')
        .where('purchase_orders.order_id', id)
        .select('purchase_orders.*', 'supplies.name as supply_name', 'suppliers.name as supplier_name'),
    ])

    res.json({
      production_orders: productionOrders,
      bottling_orders: bottlingOrders,
      purchase_orders: purchaseOrders
    })
  } catch (error) {
    console.error('Error getting automatic orders:', error)
    res.status(500).json({ error: 'Failed to get automatic orders' })
  }
}

/**
 * Aplica kit a um pedido
 */
exports.applyKit = async (req, res) => {
  try {
    const { order_id, kit_id } = req.body

    const kit = await db('kits')
      .where({ id: kit_id, active: true })
      .first()

    if (!kit) {
      return res.status(404).json({ error: 'Kit not found or inactive' })
    }

    // Atualizar pedido
    const [order] = await db('orders')
      .where({ id: order_id })
      .update({
        is_kit: true,
        kit_id: kit.id,
        discount: kit.discount_percentage,
        updated_at: db.fn.now()
      })
      .returning('*')

    res.json({ order, kit })
  } catch (error) {
    console.error('Error applying kit:', error)
    res.status(500).json({ error: 'Failed to apply kit' })
  }
}

/**
 * Edita um item do pedido (somente Pending ou Confirmed)
 */
exports.updateItem = async (req, res) => {
  try {
    const { orderId, itemId } = req.params
    const { product_id, volume_ml, quantity, unit_price, item_discount, packaging_type_id } = req.body

    const order = await db('orders').where({ id: orderId }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    // Pedido ANTIGO (importado por planilha) é livro-caixa, não pedido operacional:
    // ele nunca teve vínculo com envase — em produção são 2.846 itens importados com
    // ZERO linhas em `order_item_bottlings`, contra 377 dos pedidos do sistema. A
    // trava existe para não editar pedido que já moveu estoque; como aqui não há
    // estoque para mover, ela só impedia o usuário de corrigir erro da própria
    // planilha. Ele carrega `stock_decremented = true`, mas sem nenhum vínculo para
    // reverter. Para pedido do sistema nada muda.
    if (!order.is_legacy && !['Pending', 'Confirmed'].includes(order.status)) {
      return res.status(400).json({ error: 'Só é possível editar itens quando o pedido está Pendente ou Confirmado' })
    }

    const item = await db('order_items').where({ id: itemId, order_id: orderId }).first()
    if (!item) return res.status(404).json({ error: 'Item not found' })

    const decision = await orderDecisionEngine.executeDecision({ product_id, volume_ml, quantity })

    const updateData = {
      product_id,
      volume_ml,
      quantity,
      unit_price,
      decision_status: decision.status,
      estimated_days: decision.estimatedDays,
      decision_notes: decision.notes,
    }

    // `product_name`/`product_ref` são INSTANTÂNEOS do projeto, gravados na criação
    // do item (a tela deriva os dois do product_id escolhido — vendas.js). Até
    // 12/11/2026 este update movia só o product_id e deixava o texto antigo para
    // sempre: trocar o perfume de um item já criado produzia item apontando para o
    // projeto A com o nome do projeto B gravado. Em produção eram 12 itens assim.
    //
    // Divergência traiçoeira porque quase todas as telas resolvem o nome pelo JOIN
    // (`products.project_name`, ver getById/productionQueue) e mostram o perfume
    // certo — só o painel de pedidos do envase lia o texto cru e expunha o antigo.
    // Pior: a Fila de Produção decide o que envasar pelo product_id, então o
    // sistema produzia A enquanto aquele painel dizia B.
    //
    // Re-derivar aqui, no servidor, e não aceitar do payload: o PATCH da tela nem
    // manda esses campos, e o único valor coerente é o do product_id que está sendo
    // gravado. Projeto inexistente não zera o que já está lá (o isInt da rota já
    // barra id inválido; isto é só blindagem).
    const projeto = await db('products')
      .where({ id: parseInt(product_id) })
      .select('project_name', 'sku')
      .first()
    if (projeto) {
      updateData.product_name = projeto.project_name || ''
      updateData.product_ref  = projeto.sku || ''
    }
    if (item_discount !== undefined) updateData.item_discount = parseFloat(item_discount) || 0
    // Embalagem: só sobrescreve quando o cliente manda o campo (undefined = não mexe)
    if (packaging_type_id !== undefined) {
      updateData.packaging_type_id = packaging_type_id ? parseInt(packaging_type_id) : null
    }

    const [updated] = await db('order_items')
      .where({ id: itemId })
      .update(updateData)
      .returning('*')

    // O Desc./item abate do total pelo `orders.discount`, então editar o item
    // (desconto OU quantidade) precisa mover o discount pelo mesmo delta.
    await ajustaDescontoDoItem(orderId, descontoDoItem(updated) - descontoDoItem(item))
    // O desconto do Pix é % do subtotal, então mexer no item o move junto.
    await ajustaDescontoPix(orderId)

    // GAP G2: editar item muda o subtotal → recalcula cupom + comissão do parceiro.
    await recalcOrderCommission(orderId)

    await activityLogger.log('order_updated', 'order', orderId, {
      description: `Item ${itemId} do pedido ${order.code} atualizado`,
    })

    events.broadcast('orders-changed', { id: parseInt(orderId), action: 'item-updated' })
    res.json(updated)
  } catch (error) {
    console.error('Error updating order item:', error)
    res.status(500).json({ error: 'Failed to update order item' })
  }
}

/**
 * Vincula (ou desvincula) um envase a um item do pedido — M16 rastreabilidade.
 * Permite status: Confirmed, In Production, Ready.
 */
exports.linkBottling = async (req, res) => {
  try {
    const { orderId, itemId } = req.params
    const { bottling_id } = req.body

    const order = await db('orders').where({ id: parseInt(orderId) }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (!['Confirmed', 'In Production', 'Ready'].includes(order.status)) {
      return res.status(400).json({ error: 'Vínculo de envase só é permitido em pedidos Confirmados, Em Produção ou Prontos' })
    }

    const item = await db('order_items').where({ id: parseInt(itemId), order_id: parseInt(orderId) }).first()
    if (!item) return res.status(404).json({ error: 'Item not found' })

    if (bottling_id != null) {
      const bottling = await db('bottlings').where({ id: parseInt(bottling_id) }).first()
      if (!bottling) return res.status(404).json({ error: 'Envase não encontrado' })
      if (parseFloat(bottling.volume_ml) !== parseFloat(item.volume_ml)) {
        return res.status(400).json({
          error: `Volume incompatível: o item é de ${item.volume_ml}ml mas o envase é de ${bottling.volume_ml}ml`
        })
      }
      if (parseInt(bottling.quantity_available) < parseInt(item.quantity)) {
        return res.status(400).json({
          error: `Envase sem estoque suficiente: disponível ${bottling.quantity_available}, necessário ${item.quantity}`
        })
      }
    }

    // Quando o pedido já foi confirmado, linkBottling gerencia quantity_available diretamente
    if (order.stock_decremented) {
      if (item.bottling_id) {
        await db('bottlings').where({ id: item.bottling_id }).increment('quantity_available', parseInt(item.quantity))
      }
      if (bottling_id != null) {
        await db('bottlings').where({ id: parseInt(bottling_id) }).decrement('quantity_available', parseInt(item.quantity))
      }
    }

    const [updated] = await db('order_items')
      .where({ id: parseInt(itemId) })
      .update({ bottling_id: bottling_id != null ? parseInt(bottling_id) : null })
      .returning('*')

    events.broadcast('orders-changed', { id: parseInt(orderId), action: 'bottling-linked' })
    res.json(updated)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

/**
 * Adiciona um vínculo de envase a um item via junction table (N:N).
 * Auto-calcula a quantidade: min(restante do item, disponível no envase).
 */
exports.addBottling = async (req, res) => {
  try {
    const { orderId, itemId } = req.params
    const { bottling_id } = req.body

    const order = await db('orders').where({ id: parseInt(orderId) }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (!['Confirmed', 'In Production', 'Ready'].includes(order.status)) {
      return res.status(400).json({ error: 'Vínculo de envase só é permitido em pedidos Confirmados, Em Produção ou Prontos' })
    }

    const item = await db('order_items').where({ id: parseInt(itemId), order_id: parseInt(orderId) }).first()
    if (!item) return res.status(404).json({ error: 'Item not found' })

    const bottling = await db('bottlings').where({ id: parseInt(bottling_id) }).first()
    if (!bottling) return res.status(404).json({ error: 'Envase não encontrado' })

    if (parseFloat(bottling.volume_ml) !== parseFloat(item.volume_ml)) {
      return res.status(400).json({
        error: `Volume incompatível: item é ${item.volume_ml}ml mas envase é ${bottling.volume_ml}ml`
      })
    }

    const existing = await db('order_item_bottlings')
      .where({ order_item_id: parseInt(itemId), bottling_id: parseInt(bottling_id) })
      .first()
    if (existing) return res.status(400).json({ error: 'Este envase já está vinculado a este item' })

    const existingLinks = await db('order_item_bottlings').where({ order_item_id: parseInt(itemId) })
    const alreadyLinked = existingLinks.reduce((s, l) => s + parseInt(l.quantity), 0)
    const remaining = parseInt(item.quantity) - alreadyLinked

    if (remaining <= 0) return res.status(400).json({ error: 'Item já está completamente vinculado' })
    if (parseInt(bottling.quantity_available) <= 0) {
      return res.status(400).json({ error: 'Envase sem estoque disponível' })
    }

    const quantityToLink = Math.min(remaining, parseInt(bottling.quantity_available))

    await db.transaction(async trx => {
      await trx('order_item_bottlings').insert({
        order_item_id: parseInt(itemId),
        bottling_id:   parseInt(bottling_id),
        quantity:      quantityToLink,
      })
      if (order.stock_decremented) {
        await trx.raw(
          'UPDATE bottlings SET quantity_available = GREATEST(0, quantity_available - ?) WHERE id = ?',
          [quantityToLink, parseInt(bottling_id)]
        )
      }
    })

    events.broadcast('orders-changed', { id: parseInt(orderId), action: 'bottling-added' })
    res.json({ linked: quantityToLink, bottling_id: parseInt(bottling_id) })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

/**
 * Remove um vínculo de envase de um item de pedido.
 * Restaura o estoque se o pedido já teve estoque debitado.
 */
exports.removeBottling = async (req, res) => {
  try {
    const { orderId, itemId, linkId } = req.params

    const order = await db('orders').where({ id: parseInt(orderId) }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (!['Confirmed', 'In Production', 'Ready'].includes(order.status)) {
      return res.status(400).json({ error: 'Operação não permitida neste status' })
    }

    const link = await db('order_item_bottlings')
      .where({ id: parseInt(linkId), order_item_id: parseInt(itemId) })
      .first()
    if (!link) return res.status(404).json({ error: 'Vínculo não encontrado' })

    await db.transaction(async trx => {
      if (order.stock_decremented) {
        await trx('bottlings')
          .where({ id: link.bottling_id })
          .increment('quantity_available', parseInt(link.quantity))
      }
      await trx('order_item_bottlings').where({ id: parseInt(linkId) }).del()
    })

    events.broadcast('orders-changed', { id: parseInt(orderId), action: 'bottling-removed' })
    res.json({ removed: true })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

/**
 * Registra ou atualiza informações de pagamento do pedido
 */
exports.registerPayment = async (req, res) => {
  try {
    const { id } = req.params
    const { payment_method, amount_paid, payment_date } = req.body

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })

    const [updated] = await db('orders')
      .where({ id })
      .update({
        payment_method: payment_method || null,
        amount_paid:    amount_paid != null ? parseFloat(amount_paid) : null,
        payment_date:   payment_date || null,
        updated_at:     db.fn.now(),
      })
      .returning('*')

    // Trocar a forma de pagamento aqui também mexe no desconto do Pix (o
    // registro do pagamento é um dos caminhos que define `payment_method`).
    await ajustaDescontoPix(parseInt(id))
    await recalcOrderCommission(parseInt(id))

    await activityLogger.log('order_updated', 'order', id, {
      description: `Pagamento registrado: ${payment_method} — ${amount_paid}`,
    })

    res.json(await db('orders').where({ id }).first())
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

/**
 * Define SÓ a forma de pagamento, sem registrar valor nem data.
 *
 * Existe porque o resumo que vai para o comprador precisa sair com o desconto
 * do Pix já aplicado, e isso acontece ANTES de ele pagar — pedido do cliente em
 * 12/11/2026: "na hora de registrar o pedido aparece a opção do pagamento, mas
 * precisamos que apareça antes de registrar o pagto, para gerar o resumo
 * correto". O `registerPayment` não serve para isso: ele grava valor pago e
 * data, ou seja, afirma que o dinheiro entrou.
 *
 * Liberado em qualquer fase antes de concluída, como o frete: combinar a forma
 * de pagamento é conversa de venda, não de produção. `null` limpa a escolha (e
 * devolve o desconto do Pix).
 */
exports.updatePaymentMethod = async (req, res) => {
  try {
    const { id } = req.params
    const { payment_method } = req.body

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (['Delivered', 'Cancelled'].includes(order.status)) {
      return res.status(400).json({ error: 'Pedido concluído: forma de pagamento não pode mais ser alterada' })
    }

    const metodo = payment_method ? String(payment_method).trim() : null
    await db('orders').where({ id }).update({
      payment_method: metodo,
      updated_at: db.fn.now(),
    })

    // Ordem obrigatória: o Pix mexe no `discount`, e a base da comissão lê o
    // `discount` já gravado.
    await ajustaDescontoPix(parseInt(id))
    await recalcOrderCommission(parseInt(id))

    await activityLogger.log('order_updated', 'order', id, {
      description: `Forma de pagamento definida: ${metodo || '(nenhuma)'}`,
    })

    events.broadcast('orders-changed', { id: parseInt(id), action: 'payment-method' })
    res.json(await db('orders').where({ id }).first())
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
}

/**
 * Aplica ou remove um cupom em pedido Pendente/Confirmado
 */
exports.applyCoupon = async (req, res) => {
  try {
    const { id } = req.params
    const { coupon_code } = req.body

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (!['Pending', 'Confirmed'].includes(order.status)) {
      return res.status(400).json({ error: 'Cupom só pode ser aplicado em pedidos Pendente ou Confirmado' })
    }

    // Remover cupom
    if (!coupon_code) {
      const [updated] = await db('orders').where({ id })
        .update({ coupon_id: null, coupon_discount: 0, updated_at: db.fn.now() })
        .returning('*')
      // Sem cupom → remove qualquer comissão de parceiro do pedido
      await syncOrderCommission(order, null, 0, 0)
      return res.json({ ...updated, coupon_discount: 0 })
    }

    const coupon = await db('coupons')
      .where({ code: coupon_code.trim().toUpperCase(), active: true })
      .where('valid_from', '<=', db.fn.now())
      .where(function () {
        this.whereNull('valid_until').orWhere('valid_until', '>=', db.fn.now())
      })
      .first()

    if (!coupon) return res.status(400).json({ error: 'Cupom inválido ou expirado' })
    if (coupon.max_uses && coupon.current_uses >= coupon.max_uses) {
      return res.status(400).json({ error: 'Limite de usos do cupom atingido' })
    }

    const items    = await db('order_items').where({ order_id: id })
    const subtotal = items.reduce((s, i) => s + parseFloat(i.unit_price) * parseInt(i.quantity), 0)

    // Gap #4: validar valor mínimo do pedido
    const minOrderValue = parseFloat(coupon.min_order_value || 0)
    if (minOrderValue > 0 && subtotal < minOrderValue) {
      return res.status(400).json({ error: `Valor mínimo do pedido para este cupom: R$ ${minOrderValue.toFixed(2)}` })
    }

    // Cascata: incide sobre o subtotal menos o `discount` já gravado (Pix,
    // volume, Desc./item, manual). `order` foi lido no topo desta função, antes
    // de qualquer escrita aqui, então o discount dele é o valor corrente.
    const couponDiscount = computeCouponDiscount(coupon, items, order.discount)

    const [updated] = await db('orders').where({ id })
      .update({ coupon_id: coupon.id, coupon_discount: couponDiscount, updated_at: db.fn.now() })
      .returning('*')

    await db('coupons').where({ id: coupon.id }).increment('current_uses', 1)

    // Cupom aplicado/trocado pós-criação → sincroniza a comissão do parceiro
    await syncOrderCommission(order, coupon, subtotal, couponDiscount)

    res.json({ ...updated, coupon_code: coupon.code, coupon_type: coupon.type, coupon_discount: couponDiscount })
  } catch (error) {
    console.error('Error applying coupon:', error)
    res.status(500).json({ error: error.message })
  }
}

/**
 * Atualiza o frete do pedido (valor + tipo) em qualquer fase ANTES de concluído.
 * Bloqueado quando Entregue ou Cancelado. Mantém o padrão de broadcast SSE +
 * activity log das demais mutações de pedido.
 */
/**
 * Desconto do pedido — endpoint próprio.
 *
 * Antes a tela editava o desconto REENVIANDO `PATCH /:id/status` com o mesmo
 * status. Isso só é inócuo em Pendente e Confirmado: em 'Ready' o updateStatus
 * revalida os vínculos de envase toda vez, e salvar um desconto voltava "item
 * sem envase suficiente". Por isso o botão ficava travado nas demais fases.
 *
 * Pedido do usuário (23/09/2026): lançar desconto em todas as fases menos as
 * finais. Com endpoint próprio isso sai sem encostar em estoque nem em status.
 *
 * O desconto SEMPRE abate do total — total = Σ(preço × qtd) − discount − cupom
 * + frete, a mesma conta da tela, dos relatórios e do balancete. E como
 * "em aberto" é total − pago, mexer aqui muda junto o que falta receber.
 *
 * Atenção: `orders.discount` também carrega o Σ(Desc./item × qtd) somado na
 * criação (regra de 14/09). Gravar um valor novo SUBSTITUI esse total — é o
 * comportamento que a tela já tinha e o modal avisa em letras.
 */
exports.updateDiscount = async (req, res) => {
  try {
    const { id } = req.params
    const { discount } = req.body

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })

    const FINAIS = ['Delivered', 'Cancelled', 'Lost', 'Abandoned', 'Finalizado']
    if (FINAIS.includes(order.status)) {
      return res.status(400).json({
        error: 'Desconto não pode ser alterado em pedido finalizado (Entregue, Cancelado, Perdido ou Carrinho abandonado)',
      })
    }

    const novo = Math.max(0, parseFloat(discount) || 0)
    const [updated] = await db('orders')
      .where({ id })
      .update({ discount: novo, updated_at: db.fn.now() })
      .returning('*')

    // A base da comissão do parceiro é "perfumes − desconto − cupom", e o cupom
    // percentual também depende do subtotal: mudar o desconto muda os dois.
    await recalcOrderCommission(parseInt(id))

    await activityLogger.log('order_updated', 'order', id, {
      description: `Desconto do pedido ${order.code} alterado para ${novo}`,
    })

    events.broadcast('orders-changed', { id: parseInt(id), action: 'discount-updated' })
    res.json(updated)
  } catch (error) {
    console.error('Error updating order discount:', error)
    res.status(500).json({ error: error.message })
  }
}

exports.updateFreight = async (req, res) => {
  try {
    const { id } = req.params
    const { shipping, freight_type } = req.body

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (['Delivered', 'Cancelled'].includes(order.status)) {
      return res.status(400).json({ error: 'Frete não pode ser alterado em pedido Entregue ou Cancelado' })
    }

    const updateData = { updated_at: db.fn.now() }
    if (shipping !== undefined) updateData.shipping = Math.max(0, parseFloat(shipping) || 0)
    if (freight_type !== undefined) {
      const ft = freight_type == null ? null : String(freight_type).trim()
      updateData.freight_type = ft || null
    }

    const [updated] = await db('orders').where({ id }).update(updateData).returning('*')

    await activityLogger.log('order_updated', 'order', id, {
      description: `Frete do pedido ${order.code} atualizado`,
    })

    events.broadcast('orders-changed', { id: parseInt(id), action: 'freight-updated' })
    res.json(updated)
  } catch (error) {
    console.error('Error updating order freight:', error)
    res.status(500).json({ error: error.message })
  }
}

/**
 * Atualiza apenas os comentários/observações do pedido — disponível em qualquer
 * fase (anotação sem efeito colateral). Vem preenchido ou vazio; pode editar.
 */
exports.updateNotes = async (req, res) => {
  try {
    const { id } = req.params
    const { notes } = req.body

    const order = await db('orders').where({ id }).first()
    if (!order) return res.status(404).json({ error: 'Order not found' })

    const [updated] = await db('orders').where({ id })
      .update({ notes: notes == null ? '' : String(notes), updated_at: db.fn.now() })
      .returning('*')

    await activityLogger.log('order_updated', 'order', id, {
      description: `Comentários do pedido ${order.code} atualizados`,
    })

    events.broadcast('orders-changed', { id: parseInt(id), action: 'notes-updated' })
    res.json(updated)
  } catch (error) {
    console.error('Error updating order notes:', error)
    res.status(500).json({ error: error.message })
  }
}

/**
 * Adiciona um novo item a um pedido existente — somente enquanto Pendente
 * (pré-pedido). Em Pending o estoque ainda não foi decrementado, então basta
 * inserir o item, rodar o motor de decisão (como no create) e recalcular a
 * comissão. Mesma estrutura de insert do create() para não deixar item "órfão".
 */
exports.addItem = async (req, res) => {
  const trx = await db.transaction()
  try {
    const { orderId } = req.params
    const { product_id, volume_ml, quantity, unit_price, item_discount = 0 } = req.body

    const order = await trx('orders').where({ id: orderId }).first()
    if (!order) { await trx.rollback(); return res.status(404).json({ error: 'Order not found' }) }
    // Só em Pending E com estoque ainda não reservado. Um pedido regredido de
    // Confirmado tem o estoque restaurado (stock_decremented=false) — a checagem
    // extra é blindagem contra qualquer caminho que deixe Pending decrementado.
    // Pedido ANTIGO é exceção: não tem vínculo de envase nenhum, então não há
    // estoque reservado de verdade para proteger (ver nota em updateItem).
    if (!order.is_legacy && (order.status !== 'Pending' || order.stock_decremented)) {
      await trx.rollback()
      return res.status(400).json({ error: 'Só é possível adicionar itens enquanto o pedido está Pendente (sem estoque reservado)' })
    }

    const decision = await orderDecisionEngine.executeDecision({ product_id, volume_ml, quantity })

    const [orderItem] = await trx('order_items')
      .insert({
        order_id: order.id,
        product_id,
        product_name: req.body.product_name || '',
        product_ref: req.body.product_ref || '',
        volume_ml,
        quantity,
        unit_price,
        packaging_type_id: req.body.packaging_type_id ? parseInt(req.body.packaging_type_id) : null,
        item_discount: parseFloat(item_discount) || 0,
        decision_status: decision.status,
        estimated_days: decision.estimatedDays,
        decision_notes: decision.notes,
      })
      .returning('*')

    await orderDecisionEngine.createAutomaticOrders(order.id, orderItem.id, decision.actions, trx)

    // Item novo com Desc./item entra também no desconto do pedido (ver
    // ajustaDescontoDoItem) — senão o desconto digitado aqui não abateria nada.
    await ajustaDescontoDoItem(order.id, descontoDoItem(orderItem), trx)
    await ajustaDescontoPix(order.id, trx) // % do subtotal: item novo move o Pix

    await recalcOrderCommission(order.id, trx)

    await activityLogger.log('order_updated', 'order', order.id, {
      description: `Item adicionado ao pedido ${order.code}`,
    })

    await trx.commit()
    events.broadcast('orders-changed', { id: parseInt(orderId), action: 'item-added' })
    res.status(201).json(orderItem)
  } catch (error) {
    await trx.rollback()
    console.error('Error adding order item:', error)
    res.status(500).json({ error: 'Failed to add order item' })
  }
}

/**
 * Remove um item de um pedido — somente enquanto Pendente. Bloqueia remover o
 * último item (pedido precisa ter ≥1). Vínculos de envase e ordens automáticas
 * do item caem por CASCADE; recalcula cupom + comissão ao final.
 */
exports.removeItem = async (req, res) => {
  const trx = await db.transaction()
  try {
    const { orderId, itemId } = req.params

    const order = await trx('orders').where({ id: orderId }).first()
    if (!order) { await trx.rollback(); return res.status(404).json({ error: 'Order not found' }) }
    // Só em Pending E sem estoque reservado (ver nota em addItem).
    // Pedido ANTIGO é exceção pelo mesmo motivo: sem vínculo de envase, não há
    // estoque para devolver ao remover a linha.
    if (!order.is_legacy && (order.status !== 'Pending' || order.stock_decremented)) {
      await trx.rollback()
      return res.status(400).json({ error: 'Só é possível remover itens enquanto o pedido está Pendente (sem estoque reservado)' })
    }

    const item = await trx('order_items').where({ id: itemId, order_id: orderId }).first()
    if (!item) { await trx.rollback(); return res.status(404).json({ error: 'Item not found' }) }

    const { c } = await trx('order_items').where({ order_id: orderId }).count('* as c').first()
    if (parseInt(c) <= 1) {
      await trx.rollback()
      return res.status(400).json({ error: 'O pedido precisa ter pelo menos um item' })
    }

    // Vínculos de envase (defensivo — não deve haver em Pending); ordens
    // automáticas caem por onDelete CASCADE ao deletar o item.
    await trx('order_item_bottlings').where({ order_item_id: itemId }).del()
    await trx('order_items').where({ id: itemId }).del()

    // Devolve ao total o Desc./item que saiu junto com o item: sem isto o pedido
    // continuaria descontando um item que não existe mais.
    await ajustaDescontoDoItem(order.id, -descontoDoItem(item), trx)
    await ajustaDescontoPix(order.id, trx) // % do subtotal: item a menos move o Pix

    await recalcOrderCommission(order.id, trx)

    await activityLogger.log('order_updated', 'order', order.id, {
      description: `Item removido do pedido ${order.code}`,
    })

    await trx.commit()
    events.broadcast('orders-changed', { id: parseInt(orderId), action: 'item-removed' })
    res.json({ success: true })
  } catch (error) {
    await trx.rollback()
    console.error('Error removing order item:', error)
    res.status(500).json({ error: error.message })
  }
}

module.exports = exports
