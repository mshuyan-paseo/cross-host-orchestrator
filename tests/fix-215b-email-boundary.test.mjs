// 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：CHO 的 host-facing 诊断与归档 warning 只经
// 213-M 共享脱敏母版；句末句点邮箱整封遮为 <REDACTED_EMAIL>，200 字截断边界零明文/片段泄漏。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeArchiveWarning, sanitizeErrorText } from '../server/sanitize.ts';

const TOKENS = ['alice', 'bob', 'example', '@example', 'alice@', 'bob@'];

function assertNoEmailFragment(text, label) {
  for (const token of TOKENS) {
    assert.ok(!String(text).toLowerCase().includes(token), `${label}: leaked "${token}" -> ${text}`);
  }
}

function prefixOf(length) {
  return 'delivery detail '.repeat(60).slice(0, length);
}

test('215-B CHO: sanitizeErrorText and sanitizeArchiveWarning mask sentence-final alice@example.com. exactly', () => {
  assert.equal(sanitizeErrorText(new Error('SMTP rejected alice@example.com.')), 'SMTP rejected <REDACTED_EMAIL>.');
  assert.equal(sanitizeErrorText('mail alice@example.com.'), 'mail <REDACTED_EMAIL>.');
  assert.equal(sanitizeErrorText(new Error('**alice@example.com.**')), '**<REDACTED_EMAIL>.**');
  assert.equal(sanitizeErrorText(new Error('mail alice@example.com-')), 'mail <REDACTED_EMAIL>-');

  const warning = sanitizeArchiveWarning({
    code: 'archive.blocked',
    message: 'mail alice@example.com.',
    params: {
      to: 'bob@example.com.',
      nested: ['SMTP rejected alice@example.com.', { approval: 'alice@example.com.', count: 2, flag: true }],
    },
  });
  assert.equal(warning.code, 'archive.blocked');
  assert.equal(warning.message, 'mail <REDACTED_EMAIL>.');
  assert.equal(warning.params.to, '<REDACTED_EMAIL>.');
  assert.equal(warning.params.nested[0], 'SMTP rejected <REDACTED_EMAIL>.');
  assert.equal(warning.params.nested[1].approval, '<REDACTED_EMAIL>.');
  assert.equal(warning.params.nested[1].count, 2);
  assert.equal(warning.params.nested[1].flag, true);
});

test('215-B CHO: sanitizeErrorText 0–220 prefix scan at the 200-char cap leaks no full address or local/domain fragment', () => {
  for (let length = 0; length <= 220; length += 1) {
    const message = `${prefixOf(length)}SMTP rejected alice@example.com.`;
    const out = sanitizeErrorText(new Error(message));
    assert.ok(out.length <= 200, `prefix=${length}: length ${out.length} exceeds 200`);
    assertNoEmailFragment(out, `sanitizeErrorText prefix=${length}`);
    if (length <= 160) {
      assert.ok(out.includes('SMTP rejected <REDACTED_EMAIL>.'), `prefix=${length}: redacted reason expected: ${out}`);
    }
  }
  assert.equal(
    sanitizeErrorText(new Error('SMTP rejected alice@example.com.')),
    'SMTP rejected <REDACTED_EMAIL>.',
    'minimal sentence-final sample',
  );
});

test('215-B CHO: sanitizeArchiveWarning message and recursive params scan 0–220 prefixes at the 200-char cap with zero leakage', () => {
  for (let length = 0; length <= 220; length += 1) {
    const text = `${prefixOf(length)}SMTP rejected alice@example.com.`;
    const warning = sanitizeArchiveWarning({
      code: 'remote.archive.failed',
      message: text,
      params: { detail: text, nested: { summary: text, list: [text, 7, null] } },
    });
    const fields = [
      ['message', warning.message],
      ['params.detail', warning.params.detail],
      ['params.nested.summary', warning.params.nested.summary],
      ['params.nested.list[0]', warning.params.nested.list[0]],
    ];
    for (const [label, out] of fields) {
      assert.equal(typeof out, 'string', `${label} stays a string`);
      assert.ok(out.length <= 200, `${label} prefix=${length}: length ${out.length} exceeds 200`);
      assertNoEmailFragment(out, `${label} prefix=${length}`);
      if (length <= 160) {
        assert.ok(out.includes('SMTP rejected <REDACTED_EMAIL>.'), `${label} prefix=${length}: redacted reason expected: ${out}`);
      }
    }
    assert.equal(warning.code, 'remote.archive.failed');
    assert.equal(warning.params.nested.list[1], 7);
    assert.equal(warning.params.nested.list[2], null);
  }
});
