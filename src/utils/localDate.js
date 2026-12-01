// ─── DATA LOCAL DO NEGÓCIO ────────────────────────────────────────────────────
// O container roda em UTC (o Dockerfile não define TZ) e `toISOString()` é UTC
// por definição. Resultado: de 21h às 23h59 de Brasília o "hoje" do servidor já
// era o dia seguinte, e tudo que nascia nesse intervalo saía datado de amanhã.
//
// Não resolvemos com TZ=America/Sao_Paulo no Dockerfile de propósito: não muda
// nada em `toISOString()` e o node:18-alpine ignora fuso nomeado sem `tzdata`.
// Aqui o fuso é explícito, então o resultado não depende do container.
//
// Brasília não tem mais horário de verão desde 2019, mas usamos o Intl em vez de
// offset fixo para que a volta do DST (ou outro fuso em BUSINESS_TZ) não precise
// de alteração de código.
const BUSINESS_TZ = process.env.BUSINESS_TZ || 'America/Sao_Paulo'

// `en-US` e partes numéricas explícitas em vez de `en-CA`: o ICU reduzido de
// algumas imagens Alpine cai no locale default e devolveria M/D/YYYY, quebrando
// o parse. O formato é montado por nós, não pelo locale.
let fmt = null
try {
  fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  })
} catch {
  fmt = null // sem dados de fuso: cai no offset fixo de Brasília abaixo
}

// 'YYYY-MM-DD' no fuso do negócio. Use em TODO default de campo de data.
function hojeLocal (date = new Date()) {
  if (fmt) {
    const p = {}
    for (const part of fmt.formatToParts(date)) p[part.type] = part.value
    if (p.year && p.month && p.day) return `${p.year}-${p.month}-${p.day}`
  }
  // Fallback: UTC-3 fixo (Brasília sem horário de verão).
  return new Date(date.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

// 'YYYY-MM' no fuso do negócio (competência de comissão, p.ex.).
function mesLocal (date = new Date()) {
  return hojeLocal(date).slice(0, 7)
}

// ─── DIA DE UM VALOR QUE JÁ É DATA ────────────────────────────────────────────
// Para colunas `date` (production_date, maceration_start/end, bottling_date):
// devolve o dia GRAVADO, sem deslocar fuso. Não use hojeLocal() para isto —
// hojeLocal converte um INSTANTE para o fuso do negócio; aqui não há instante,
// só um dia de calendário.
//
// O driver do pg monta a Date de uma coluna `date` com o construtor LOCAL
// (meia-noite no fuso do processo), então os getters locais devolvem o dia
// gravado tanto no container em UTC quanto numa máquina em Brasília.
function diaDe (valor) {
  if (valor == null || valor === '') return null
  if (valor instanceof Date) {
    if (isNaN(valor.getTime())) return null
    const yyyy = valor.getFullYear()
    const mm = String(valor.getMonth() + 1).padStart(2, '0')
    const dd = String(valor.getDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
  }
  const s = String(valor).slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null
}

// Dias de 'YYYY-MM-DD' a 'YYYY-MM-DD' (negativo se `ate` já passou).
// Via Date.UTC: contar em dias de calendário não pode ser afetado por fuso nem
// por horário de verão — era o que fazia a conta de maceração errar em um dia
// depois das 21h, quando "hoje" já era meia-noite UTC do dia seguinte.
function diffDias (de, ate) {
  if (!de || !ate) return null
  const ms = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))
  return Math.round((ms(ate) - ms(de)) / 86400000)
}

// 'YYYY-MM-DD' somado de `n` dias (n negativo volta no tempo).
// Date.UTC pelo mesmo motivo de diffDias: soma de dias de calendário não pode
// escorregar por fuso.
function somaDias (dia, n) {
  if (!dia) return null
  const t = Date.UTC(+dia.slice(0, 4), +dia.slice(5, 7) - 1, +dia.slice(8, 10)) + n * 86400000
  return new Date(t).toISOString().slice(0, 10)
}

module.exports = { BUSINESS_TZ, hojeLocal, mesLocal, diaDe, diffDias, somaDias }
