// The model is told to call hand_off_to_person before promising an answer, and place_order before
// saying an order is taken. Now and then it only says so (measured 29 Dec 2026), and the customer
// waits for somebody nobody warned. This reads the reply as the customer does, to warn the team anyway.

const SOON = '(?:enseguida|en seguida|ahorita|en breve|pronto|luego|mas tarde|en un (?:momento|momentico|momentito|ratico|ratito|rato|minuto|segundo))'
const WILL_TELL = '(?:confirm(?:o|amos|an|a)|avis(?:o|amos|an)|respond(?:o|emos|en)|atien(?:do|de|den)|atendemos)'

/** Without accents, since the model does not always write them. */
const PROMISES = [
  // "déjame revisarlo", "permíteme consultar"
  /\b(?:dejame|dejanos|permiteme|permitenos)\s+(?:que\s+)?(?:te\s+)?(?:lo\s+|la\s+)?(?:revis|verific|consult|confirm|averigu|pregunt|chequ)/,
  // "lo reviso y te confirmo", "lo consultamos y te avisamos"
  /\b(?:revis|verific|consult|averigu|pregunt|chequ)(?:o|amos|e)\b[^.!?\n]{0,40}\by\s+te\s/,
  // "en un momento te atendemos", "te lo confirmo enseguida"
  new RegExp(`\\b${SOON}\\s+(?:te|se)\\s+(?:lo\\s+|la\\s+|los\\s+)?${WILL_TELL}\\b`),
  new RegExp(`\\bte\\s+(?:lo\\s+|la\\s+)?${WILL_TELL}\\b[^.!?\\n:]{0,20}\\b${SOON}\\b`),
  // "te lo confirma alguien del local", "te paso con alguien"
  /\bte\s+(?:lo\s+|la\s+)?(?:confirma|responde|atiende)\s+(?:mejor\s+)?(?:alguien|una persona|uno de)/,
  /\b(?:paso|pasarte|comunico|comunicarte|pongo)\s+con\s/,
  /\b(?:i|we)(?:'|’)ll (?:check|confirm|get back)\b/,
]

/** Only true when place_order saved it, and then the server writes the answer itself. */
const ORDER_TAKEN = [
  /\bya\s+(?:registr|tom|recib|anot)[a-z]*\s+(?:nota\s+de\s+)?tu\s+pedido\b/,
  /\bpedido\s+(?:ya\s+)?(?:quedo|fue|esta)\s+(?:registrad|confirmad|anotad|list)o\b/,
  /\bya\s+quedo\s+(?:todo\s+listo|registrado|confirmado)\b/,
  /\bte\s+(?:enviamos|envio|pasamos|escribimos|llegan)\b[^.!?\n]{0,40}\bpago\b/,
]

const plainText = (reply: string) => reply.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** Whether this reply leaves the customer waiting for somebody to answer later. */
export function promisesAnAnswer(reply: string): boolean {
  const plain = plainText(reply)
  return PROMISES.some((promise) => promise.test(plain))
}

/** Whether this reply tells the customer their order is taken. */
export function saysOrderTaken(reply: string): boolean {
  const plain = plainText(reply)
  return ORDER_TAKEN.some((claim) => claim.test(plain))
}
