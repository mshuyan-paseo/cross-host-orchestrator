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

// 派单 218-B：217-M 母版根治连字符后缀 / IDN / atext 特殊字符 / 带引号 local-part
// 与 CJK TLD 尾词吞并；CHO 的诊断与归档 warning 出口保持 <REDACTED_EMAIL> 占位。
const EMAIL_CASES_218B = [
  ['SMTP rejected alice@example.com-please', 'SMTP rejected <REDACTED_EMAIL>-please', ['alice', 'example.com', 'example']],
  ['alice@example.中国', '<REDACTED_EMAIL>', ['alice', 'example', '中国']],
  ['alice&bob@example.com', '<REDACTED_EMAIL>', ['alice', 'bob', 'example.com', 'example', '&bob']],
  ['"alice ops"@example.com', '<REDACTED_EMAIL>', ['alice', 'ops', 'example.com', 'example']],
  ['联系 alice@例子.公司失败', '联系 <REDACTED_EMAIL>失败', ['alice', '例子', '公司']],
];

test('218-B CHO: sanitizeErrorText and sanitizeArchiveWarning mask hyphen-suffix, IDN, ampersand and quoted-local emails exactly', () => {
  for (const [input, expected, forbidden] of EMAIL_CASES_218B) {
    assert.equal(sanitizeErrorText(new Error(input)), expected, `sanitizeErrorText(Error) exact output for ${input}`);
    assert.equal(sanitizeErrorText(input), expected, `sanitizeErrorText(string) exact output for ${input}`);
    const warning = sanitizeArchiveWarning({
      code: 'archive.blocked',
      message: input,
      params: { to: input, nested: [input, { approval: input, count: 2, flag: true }] },
    });
    assert.equal(warning.code, 'archive.blocked');
    assert.equal(warning.message, expected, `sanitizeArchiveWarning.message exact output for ${input}`);
    assert.equal(warning.params.to, expected, `sanitizeArchiveWarning.params.to exact output for ${input}`);
    assert.equal(warning.params.nested[0], expected, `sanitizeArchiveWarning.params.nested[0] exact output for ${input}`);
    assert.equal(warning.params.nested[1].approval, expected, `sanitizeArchiveWarning.params.nested[1].approval exact output for ${input}`);
    assert.equal(warning.params.nested[1].count, 2);
    assert.equal(warning.params.nested[1].flag, true);
    for (const token of forbidden) {
      assert.ok(!expected.toLowerCase().includes(token.toLowerCase()), `redacted output does not retain ${token}: ${expected}`);
      assert.ok(!String(warning.message).toLowerCase().includes(token.toLowerCase()), `warning does not leak ${token}: ${warning.message}`);
    }
  }
  const cjkTail = sanitizeErrorText(new Error('联系 alice@例子.公司失败'));
  assert.equal(cjkTail, '联系 <REDACTED_EMAIL>失败', 'CJK TLD boundary keeps the trailing prose word 失败');
  assert.ok(cjkTail.endsWith('失败'), 'the failure reason after the address is never swallowed');
});

test('218-B CHO: sanitizeErrorText and sanitizeArchiveWarning keep icon@2x.webp and left-pad@1.3.0-rc readable', () => {
  for (const input of [
    'icon@2x.webp',
    'Cannot decode icon@2x.webp',
    'left-pad@1.3.0-rc',
    'Cannot resolve package left-pad@1.3.0-rc from registry',
  ]) {
    assert.equal(sanitizeErrorText(input), input, `sanitizeErrorText(string) keeps ${input}`);
    assert.equal(sanitizeErrorText(new Error(input)), input, `sanitizeErrorText(Error) keeps ${input}`);
    const warning = sanitizeArchiveWarning({ message: input, params: { detail: input, nested: [input] } });
    assert.equal(warning.message, input, `sanitizeArchiveWarning.message keeps ${input}`);
    assert.equal(warning.params.detail, input, `sanitizeArchiveWarning.params.detail keeps ${input}`);
    assert.equal(warning.params.nested[0], input, `sanitizeArchiveWarning.params.nested[0] keeps ${input}`);
  }
});

// 派单 220-B 阶段二（220-M 定稿母版）：引号内含 @ 本地部、RFC 域字面量、新增已委派中文 TLD 尾词保留、
// 真实 .mov TLD 与 @2x 资源乘数区分；CHO 诊断与归档 warning 出口保持 <REDACTED_EMAIL> 占位并精确幂等。
const EMAIL_CASES_220M = [
  ['"alice@example.com"@example.org', '<REDACTED_EMAIL>'],
  ['user@[192.168.1.1]', '<REDACTED_EMAIL>'],
  ['alice@example.网站优化', '<REDACTED_EMAIL>优化'],
  ['alice@example.mov', '<REDACTED_EMAIL>'],
];
const expectedArchiveWarning220M = (expected) => ({
  code: 'archive.blocked',
  message: expected,
  params: { to: expected, nested: [expected, { approval: expected, count: 2, flag: true }] },
});

test('220-M CHO: sanitizeErrorText and sanitizeArchiveWarning mask quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD exactly and idempotently', () => {
  for (const [input, expected] of EMAIL_CASES_220M) {
    assert.equal(sanitizeErrorText(new Error(input)), expected, `220-M sanitizeErrorText(Error) exact output for ${input}`);
    assert.equal(sanitizeErrorText(input), expected, `220-M sanitizeErrorText(string) exact output for ${input}`);
    const warning = sanitizeArchiveWarning({
      code: 'archive.blocked',
      message: input,
      params: { to: input, nested: [input, { approval: input, count: 2, flag: true }] },
    });
    const expectedWarning = expectedArchiveWarning220M(expected);
    assert.deepEqual(warning, expectedWarning, `220-M sanitizeArchiveWarning exact recursive output for ${input}`);
    assert.equal(sanitizeErrorText(expected), expected, `220-M sanitizeErrorText(string) idempotent for ${input}`);
    assert.equal(sanitizeErrorText(new Error(expected)), expected, `220-M sanitizeErrorText(Error) idempotent for ${input}`);
    assert.deepEqual(sanitizeArchiveWarning(expectedWarning), expectedWarning, `220-M sanitizeArchiveWarning idempotent for ${input}`);
  }
  assert.equal(sanitizeErrorText('alice@example.网站优化'), '<REDACTED_EMAIL>优化', '220-M new delegated CJK TLD .网站 keeps trailing prose word 优化');
  assert.ok(sanitizeErrorText('alice@example.网站优化').endsWith('优化'), '220-M reason word after .网站 is never swallowed');
});

test('220-M CHO: clip@2x.mov resource name stays verbatim and idempotent through sanitizeErrorText and sanitizeArchiveWarning', () => {
  const asset = 'clip@2x.mov';
  assert.equal(sanitizeErrorText(asset), asset, '220-M sanitizeErrorText(string) keeps clip@2x.mov verbatim');
  assert.equal(sanitizeErrorText(new Error(asset)), asset, '220-M sanitizeErrorText(Error) keeps clip@2x.mov verbatim');
  const expectedWarning = expectedArchiveWarning220M(asset);
  const warning = sanitizeArchiveWarning({
    code: 'archive.blocked',
    message: asset,
    params: { to: asset, nested: [asset, { approval: asset, count: 2, flag: true }] },
  });
  assert.deepEqual(warning, expectedWarning, '220-M sanitizeArchiveWarning keeps clip@2x.mov verbatim in message and recursive params');
  assert.equal(sanitizeErrorText(asset), asset, '220-M sanitizeErrorText(string) idempotent on clip@2x.mov');
  assert.equal(sanitizeErrorText(new Error(asset)), asset, '220-M sanitizeErrorText(Error) idempotent on clip@2x.mov');
  assert.deepEqual(sanitizeArchiveWarning(expectedWarning), expectedWarning, '220-M sanitizeArchiveWarning idempotent on clip@2x.mov');
  assert.ok(!JSON.stringify(warning).includes('<REDACTED_EMAIL>'), '220-M does not mis-mask clip@2x.mov as an email');
});

// 派单 224-M（共享母版邮箱脱敏默认遮蔽 + 三类整域名例外）：混写变音符 IDN、版本前缀真实 TLD、
// 预发布词表外的真实 TLD、com1 类数字尾标签一律整封遮为 <REDACTED_EMAIL>；完整版本、资源扩展名、
// 数字密度资源名与非邮箱令牌保持原样。CHO 诊断与归档 warning 出口只经共享母版且精确幂等。
const EMAIL_CASES_224M = [
  ['alice@example.vermögensberater', '<REDACTED_EMAIL>'],
  ['alice@example.vermögensberatung.', '<REDACTED_EMAIL>.'],
  ['alice@v1.2.3-rc.example.com', '<REDACTED_EMAIL>'],
  ['SMTP rejected alice@v2.0.0-beta.example.com.', 'SMTP rejected <REDACTED_EMAIL>.'],
  ['pkg@1.2.3-rc.dev', '<REDACTED_EMAIL>'],
  ['pkg@1.2.3-rc.next', '<REDACTED_EMAIL>'],
  ['alice@v1.2.3-rc.example.zip', '<REDACTED_EMAIL>'],
  ['alice@example.com1', '<REDACTED_EMAIL>'],
  ['SMTP rejected alice@example.com1.', 'SMTP rejected <REDACTED_EMAIL>.'],
  ['contact alice@example.co1m now', 'contact <REDACTED_EMAIL> now'],
  ['contact alice@example.com2024年', 'contact <REDACTED_EMAIL>年'],
  ['alice@example.com1-please', '<REDACTED_EMAIL>-please'],
];
const expectedArchiveWarning224M = (expected) => ({
  code: 'archive.blocked',
  message: expected,
  params: { to: expected, nested: [expected, { approval: expected, count: 2, flag: true }] },
});

test('224-M CHO: default-masked mixed IDN, version-prefixed real TLD and digit-suffix labels are masked whole and idempotently', () => {
  for (const [input, expected] of EMAIL_CASES_224M) {
    assert.equal(sanitizeErrorText(new Error(input)), expected, `224-M sanitizeErrorText(Error) exact output for ${input}`);
    assert.equal(sanitizeErrorText(input), expected, `224-M sanitizeErrorText(string) exact output for ${input}`);
    const warning = sanitizeArchiveWarning({
      code: 'archive.blocked',
      message: input,
      params: { to: input, nested: [input, { approval: input, count: 2, flag: true }] },
    });
    const expectedWarning = expectedArchiveWarning224M(expected);
    assert.deepEqual(warning, expectedWarning, `224-M sanitizeArchiveWarning exact recursive output for ${input}`);
    assert.ok(!expected.includes(input), `224-M no raw address survives for ${input}: ${expected}`);
    assert.equal(sanitizeErrorText(expected), expected, `224-M sanitizeErrorText(string) idempotent for ${input}`);
    assert.equal(sanitizeErrorText(new Error(expected)), expected, `224-M sanitizeErrorText(Error) idempotent for ${input}`);
    assert.deepEqual(sanitizeArchiveWarning(expectedWarning), expectedWarning, `224-M sanitizeArchiveWarning idempotent for ${input}`);
  }
});

test('224-M CHO: asset extensions, numeric-density resources, complete versions and non-address tokens stay verbatim', () => {
  for (const input of [
    'report@example.docx',
    'photo@1.5x.png',
    'clip@2x.mov',
    'data@2x.map',
    'icon@example.woff2',
    'pkg@2.0.0-beta.1',
    'pkg@1.3.0-rc',
    'pkg@1.2.3',
    'actions/checkout@v4.1.1',
    'left-pad@1.3.0-rc',
    'alice@example.c',
    'alice@example.com1.2',
  ]) {
    assert.equal(sanitizeErrorText(input), input, `224-M sanitizeErrorText(string) keeps ${input}`);
    assert.equal(sanitizeErrorText(new Error(input)), input, `224-M sanitizeErrorText(Error) keeps ${input}`);
    const warning = sanitizeArchiveWarning({ message: input, params: { detail: input, nested: [input] } });
    assert.equal(warning.message, input, `224-M sanitizeArchiveWarning.message keeps ${input}`);
    assert.equal(warning.params.detail, input, `224-M sanitizeArchiveWarning.params.detail keeps ${input}`);
    assert.equal(warning.params.nested[0], input, `224-M sanitizeArchiveWarning.params.nested[0] keeps ${input}`);
    assert.ok(!JSON.stringify(warning).includes('<REDACTED_EMAIL>'), `224-M does not mis-mask ${input} as an email`);
    assert.equal(sanitizeErrorText(warning.message), warning.message, `224-M sanitizeErrorText idempotent on ${input}`);
    assert.deepEqual(sanitizeArchiveWarning(warning), warning, `224-M sanitizeArchiveWarning idempotent on ${input}`);
  }
});

// 派单 228-M（PEM 私钥整块脱敏）：合成假 PEM（非真实密钥），末行 LU07IE5PVCA= 不足 32 字；
// 闭合块含头/体/末行/尾整体替换为单个 <REDACTED>，CRLF 原样保留，未闭合截断态 fail-closed。
// CHO 诊断与归档 warning 出口只经共享母版且精确幂等。
const PEM_CLOSED_228M = [
  'key dump follows:',
  '-----BEGIN PRIVATE KEY-----',
  'U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtTTsgTk9UIGEg',
  'LU07IE5PVCA=',
  '-----END PRIVATE KEY-----',
  'after kept',
].join('\n');
const PEM_RSA_CRLF_228M = [
  'win log line',
  '-----BEGIN RSA PRIVATE KEY-----',
  'U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtTTsgTk9UIGEg',
  'LU07IE5PVCA=',
  '-----END RSA PRIVATE KEY-----',
  'next kept',
].join('\r\n');
const PEM_UNCLOSED_228M = [
  'upload interrupted: -----BEGIN RSA PRIVATE KEY-----',
  'U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtTTsgTk9UIGEg',
  'LU07IE5PVCA=',
].join('\n');

test('228-M CHO: sanitizeErrorText and sanitizeArchiveWarning mask whole PEM private-key blocks including short final lines and truncated tails', () => {
  const expectedClosed = 'key dump follows:\n<REDACTED>\nafter kept';
  const expectedCrlf = 'win log line\r\n<REDACTED>\r\nnext kept';
  const expectedUnclosed = 'upload interrupted: <REDACTED>';
  const leakTokens = ['-----BEGIN', '-----END', 'PRIVATE KEY', 'Proc-Type', 'DEK-Info', 'U3ludGhldGlj', 'LU07IE5PVCA='];
  for (const [label, input, expected] of [
    ['closed multiline', PEM_CLOSED_228M, expectedClosed],
    ['closed CRLF RSA', PEM_RSA_CRLF_228M, expectedCrlf],
    ['unclosed truncated RSA', PEM_UNCLOSED_228M, expectedUnclosed],
  ]) {
    assert.equal(sanitizeErrorText(input), expected, `228-M ${label}: sanitizeErrorText(string) exact output`);
    assert.equal(sanitizeErrorText(new Error(input)), expected, `228-M ${label}: sanitizeErrorText(Error) exact output`);
    assert.ok(expected.length <= 200, `228-M ${label}: bounded within 200`);
    for (const token of leakTokens) {
      assert.ok(!expected.includes(token), `228-M ${label}: must not leak ${token}: ${expected}`);
    }
    assert.equal(sanitizeErrorText(expected), expected, `228-M ${label}: sanitizeErrorText(string) idempotent`);
    assert.equal(sanitizeErrorText(new Error(expected)), expected, `228-M ${label}: sanitizeErrorText(Error) idempotent`);
  }
  const warning = sanitizeArchiveWarning({
    code: 'archive.blocked',
    message: PEM_CLOSED_228M,
    params: { detail: PEM_UNCLOSED_228M, nested: [PEM_RSA_CRLF_228M, { approval: PEM_CLOSED_228M, count: 2, flag: true }] },
  });
  const expectedWarning = {
    code: 'archive.blocked',
    message: expectedClosed,
    params: { detail: expectedUnclosed, nested: [expectedCrlf, { approval: expectedClosed, count: 2, flag: true }] },
  };
  assert.deepEqual(warning, expectedWarning, '228-M sanitizeArchiveWarning exact recursive output');
  const serialized = JSON.stringify(warning);
  for (const token of leakTokens) {
    assert.ok(!serialized.includes(token), `228-M archive warning must not leak ${token}: ${serialized}`);
  }
  assert.deepEqual(sanitizeArchiveWarning(warning), warning, '228-M sanitizeArchiveWarning idempotent');
});
