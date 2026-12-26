import test from 'node:test'
import assert from 'node:assert/strict'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { encodeSegment, projectKey } from '../lib/paths.js'
import { readLogHeader, rewriteHeaderCwd, scanZstdFrames } from '../lib/log-file.js'
import { parseMoveRequest } from '../index.js'

const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const ID = 'session-11111111-2222-3333-4444-555555555555'
const OLD_CWD = 'C:\\Users\\Test\\Workspace A'
const NEW_CWD = 'C:\\Users\\Test\\Workspace B'

function header(cwd = OLD_CWD, id = ID) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1700000000000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  }
}

function zstdLog(headerObject = header()) {
  const frames = [
    JSON.stringify(headerObject) + '\n',
    JSON.stringify({ type: 'user/message', seq: 0, time: 1, data: { text: 'hello' } }) + '\n'
      + JSON.stringify({ type: 'assistant/message', seq: 1, time: 2, data: { text: 'world' } }) + '\n',
    JSON.stringify({ type: 'session/title', seq: 2, time: 3, data: { title: 'Исходный заголовок', messageSeqs: [0] } }) + '\n',
  ]
  return Buffer.concat(frames.map(text => zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM)))
}

test('projectKey matches the JSONL backend directory names for paths', () => {
  assert.equal(
    projectKey('C:\\Users\\JoJo\\Documents\\deepseek-harness\\dsh-plugins'),
    '--C-Users-JoJo-Documents-deepseek-harness-dsh-plugins--',
  )
  assert.equal(
    projectKey('C:/Users/JoJo/Documents/deepseek-harness/default-workspace'),
    '--C-Users-JoJo-Documents-deepseek-harness-default-workspace--',
  )
  assert.equal(projectKey('C:\\A B'), '--C-A~0020B--')
  assert.equal(projectKey('C:\\'), '--C---')
})

test('encodeSegment escapes path-dangerous characters injectively', () => {
  assert.equal(encodeSegment('session-abc_1.2'), 'session-abc_1.2')
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
  assert.equal(encodeSegment('a/b'), 'a~002Fb')
  assert.notEqual(encodeSegment('a/b'), encodeSegment('a\\b'))
})

test('zstd rewrite changes only the header frame and keeps every event frame byte-identical', () => {
  const original = zstdLog()
  const originalFrames = scanZstdFrames(original).frames
  assert.equal(originalFrames.length, 3)
  const rewritten = rewriteHeaderCwd(original, {
    compressed: true,
    id: ID,
    oldCwd: OLD_CWD,
    newCwd: NEW_CWD,
  })
  const newFrames = scanZstdFrames(rewritten).frames
  assert.equal(newFrames.length, originalFrames.length)
  assert.deepEqual(rewritten.subarray(newFrames[0].end), original.subarray(originalFrames[0].end))
  assert.equal(readLogHeader(rewritten, { compressed: true, id: ID }).cwd, NEW_CWD)
  assert.equal(readLogHeader(original, { compressed: true, id: ID }).cwd, OLD_CWD)

  const oldLines = zstdDecompressSync(original).toString('utf8').split('\n')
  const newLines = zstdDecompressSync(rewritten).toString('utf8').split('\n')
  assert.equal(oldLines.length, newLines.length)
  assert.deepEqual(newLines.slice(1), oldLines.slice(1))
  assert.equal(JSON.parse(newLines[0]).cwd, NEW_CWD)
  assert.equal(JSON.parse(newLines[0]).title, undefined)
})

test('plain JSONL rewrite changes only its first line', () => {
  const original = Buffer.from(
    JSON.stringify(header()) + '\n'
    + JSON.stringify({ type: 'user/message', seq: 0, data: { text: 'привет' } }) + '\n',
    'utf8',
  )
  const rewritten = rewriteHeaderCwd(original, {
    compressed: false,
    id: ID,
    oldCwd: OLD_CWD,
    newCwd: NEW_CWD,
  })
  assert.deepEqual(rewritten.subarray(rewritten.indexOf(0x0A)), original.subarray(original.indexOf(0x0A)))
  assert.equal(readLogHeader(rewritten, { compressed: false, id: ID }).cwd, NEW_CWD)
})

test('rewrite refuses wrong identity, cwd, and corrupted frames', () => {
  const original = zstdLog()
  assert.throws(
    () => rewriteHeaderCwd(original, { compressed: true, id: 'session-other', oldCwd: OLD_CWD, newCwd: NEW_CWD }),
    error => error.code === 'session-move/unsupported-format',
  )
  assert.throws(
    () => rewriteHeaderCwd(original, { compressed: true, id: ID, oldCwd: 'C:\\Other', newCwd: NEW_CWD }),
    error => error.code === 'session-move/unsupported-storage',
  )
  const badMagic = Buffer.from(original)
  badMagic[0] = 0
  assert.throws(
    () => rewriteHeaderCwd(badMagic, { compressed: true, id: ID, oldCwd: OLD_CWD, newCwd: NEW_CWD }),
    error => error.code === 'session-move/corrupt-log',
  )
  assert.throws(
    () => rewriteHeaderCwd(original.subarray(0, original.length - 5), {
      compressed: true, id: ID, oldCwd: OLD_CWD, newCwd: NEW_CWD,
    }),
    error => error.code === 'session-move/corrupt-log',
  )
})

test('rewrite rejects a first frame that mixes the header with event lines', () => {
  const combined = zstdCompressSync(Buffer.from(
    JSON.stringify(header()) + '\n' + JSON.stringify({ type: 'user/message', seq: 0 }) + '\n',
    'utf8',
  ), CHECKSUM)
  assert.throws(
    () => rewriteHeaderCwd(combined, { compressed: true, id: ID, oldCwd: OLD_CWD, newCwd: NEW_CWD }),
    error => error.code === 'session-move/unsupported-format',
  )
})

test('parseMoveRequest validates both ids', () => {
  assert.deepEqual(parseMoveRequest({ sessionId: ID, targetWorkspaceId: 'workspace-1' }), {
    sessionId: ID,
    targetWorkspaceId: 'workspace-1',
  })
  for (const payload of [null, [], {}, { sessionId: ID }, { sessionId: '../x', targetWorkspaceId: 'w' },
    { sessionId: ID, targetWorkspaceId: 'a/b' }, { sessionId: 3, targetWorkspaceId: 'w' }]) {
    assert.throws(() => parseMoveRequest(payload), error => error.code === 'session-move/invalid-request')
  }
})
