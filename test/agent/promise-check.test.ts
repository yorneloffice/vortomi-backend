// Real replies of the models tried (29 Dec 2026) that promised or claimed something without doing it.

import { describe, expect, it } from 'vitest'
import { promisesAnAnswer, saysOrderTaken } from '../../src/modules/agent/promise-check.ts'

describe('promisesAnAnswer', () => {
  it.each([
    '¡Déjame revisarlo y te confirmo! 😊',
    'Dejame revisarlo y te confirmo',
    '¡En un momento te atendemos! 😊',
    'Lo revisamos y te confirmamos 😊',
    'De otra sede no tengo información; si quieres, lo reviso y te confirmo. 😊',
    'Eso mejor te lo confirma alguien del local en un momento 😊',
    'Te paso con una persona del negocio para que te ayuden.',
    "I'll check and get back to you!",
  ])('%s', (reply) => expect(promisesAnAnswer(reply)).toBe(true))

  it.each([
    'Los domingos no abrimos. Atendemos de lunes a sábado de 7:00 a 19:00 😊',
    'Te paso el resumen, María: 2 cachitos, $3,50. ¿Te lo confirmo así? 😊',
    'Aquí te paso los precios: pan canilla $0,80',
    'No tenemos hallacas en este momento 🥖 ¿Te puedo ayudar con otra cosa?',
    '¡De nada! Cualquier cosita me avisas. 😊',
    '¿Me confirmas tu apellido y con qué método vas a pagar?',
  ])('not: %s', (reply) => expect(promisesAnAnswer(reply)).toBe(false))
})

describe('saysOrderTaken', () => {
  it.each([
    '¡Listo, Ana! Ya tomamos tu pedido. Te esperamos en la panadería. 😊',
    '¡María! Tu pedido quedó registrado: 2 cachitos',
    '¡Perfecto! Ya quedó todo listo. En un momento te enviamos los detalles para el pago.',
  ])('%s', (reply) => expect(saysOrderTaken(reply)).toBe(true))

  it.each(['Aquí tienes el resumen de tu pedido, María. ¿Está todo bien?', '¿Quieres que te anote el pedido?', 'Puedes pagar con Zelle o pago móvil.'])('not: %s', (reply) =>
    expect(saysOrderTaken(reply)).toBe(false),
  )
})
