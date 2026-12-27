import {describe, expect, test} from 'bun:test'
import {redactReportText, redactReportValue} from './report-redaction'

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
// Made up here, signed by nobody.
const JWT = [part({alg: 'none'}), part({sub: 'example'}), part({made: 'up'})].join('.')

describe('redactReportValue', () => {
  test('replaces credential fields at any depth and keeps the rest', () => {
    const context = {
      app: {version: '3.5.0', build: 12},
      runtime: {core: {core_token: 'opaque-value', auth_email: 'person@example.com', connected: true}},
      list: [{apiKey: 'opaque-value', name: 'Notes'}],
      auth: {token: {value: 'opaque-value', expiresAt: 123}},
    }
    const before = structuredClone(context)
    expect(redactReportValue(context)).toEqual({
      app: {version: '3.5.0', build: 12},
      runtime: {core: {core_token: '[REDACTED]', auth_email: 'person@example.com', connected: true}},
      list: [{apiKey: '[REDACTED]', name: 'Notes'}],
      auth: {token: {value: '[REDACTED]', expiresAt: 123}},
    })
    expect(context).toEqual(before)
  })

  test('keeps flags, numbers, nulls and empty strings in credential fields', () => {
    const value = {hasToken: true, tokenCount: 3, core_token: '', refreshToken: null}
    expect(redactReportValue(value)).toEqual(value)
  })

  test('replaces credential-shaped text under ordinary field names', () => {
    expect(redactReportValue({note: `failed with ${JWT} at start`})).toEqual({note: 'failed with [REDACTED] at start'})
  })

  test('leaves dates alone', () => {
    const at = new Date(0)
    expect(redactReportValue({at}).at).toBe(at)
  })
})

describe('redactReportText', () => {
  test('replaces bearer values', () => {
    expect(redactReportText(`Authorization: Bearer ${'x'.repeat(24)} sent`)).toBe('Authorization: Bearer [REDACTED] sent')
  })

  test('leaves what people write alone', () => {
    const text = 'The token screen says "Bearer of news". My password reset email never came; version 3.5.0.1.'
    expect(redactReportText(text)).toBe(text)
  })
})
