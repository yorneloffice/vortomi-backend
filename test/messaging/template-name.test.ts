import { describe, expect, it } from 'vitest'
import { META_NAME, firstFreeName, technicalName } from '../../src/modules/templates/template-name.ts'

describe('technicalName', () => {
  it('turns the name people typed into the one Meta accepts', () => {
    expect(technicalName('Aviso de pedido')).toBe('aviso_de_pedido')
    expect(technicalName('  Promoción del día Nº1!  ')).toBe('promocion_del_dia_n_1')
    expect(technicalName('Año nuevo — 2027')).toBe('ano_nuevo_2027')
  })

  it('never gives Meta an empty or too long name', () => {
    expect(technicalName('🎉🎉')).toBe('template')
    expect(META_NAME.test(technicalName('a'.repeat(600)))).toBe(true)
  })
})

describe('firstFreeName', () => {
  it('adds the first free number', () => {
    expect(firstFreeName('aviso', new Set())).toBe('aviso')
    expect(firstFreeName('aviso', new Set(['aviso', 'aviso_2']))).toBe('aviso_3')
  })
})
