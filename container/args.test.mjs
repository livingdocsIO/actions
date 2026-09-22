import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buildRun, pickJobNetwork, serviceEntry, split} from './args.mjs'

test('pickJobNetwork finds the one job network', () => {
  assert.equal(pickJobNetwork(['bridge', 'github_network_abc', 'host', 'none', '']), 'github_network_abc')
  assert.equal(pickJobNetwork(['bridge', 'host', 'none']), '')
  assert.throws(() => pickJobNetwork(['github_network_a', 'github_network_b']), /pass the network input/)
})

test('serviceEntry maps published ports like job.services', () => {
  const inspected = {
    '9200/tcp': [{HostIp: '0.0.0.0', HostPort: '9201'}, {HostIp: '::', HostPort: '9201'}],
    '9300/tcp': null
  }
  assert.deepEqual(serviceEntry('elasticsearch', 'abc', 'net', inspected), {
    elasticsearch: {id: 'abc', network: 'net', ports: {9200: '9201'}}
  })
  assert.deepEqual(serviceEntry('redis', 'abc', '', null), {redis: {id: 'abc', network: '', ports: {}}})
})

test('split keeps quoted and empty arguments', () => {
  assert.deepEqual(split('redis-server --save "" --tls-port 6379 --port 0'), [
    'redis-server', '--save', '', '--tls-port', '6379', '--port', '0'
  ])
  assert.deepEqual(split(`sh -c 'echo "a b"' x\\ y`), ['sh', '-c', 'echo "a b"', 'x y'])
  assert.deepEqual(split('  '), [])
  assert.throws(() => split('echo "open'), /Unterminated/)
})

test('buildRun detaches onto the network with an alias', () => {
  const run = buildRun({
    image: 'redis:8-alpine',
    name: 'redis',
    network: 'github_network_abc',
    volumes: './redis-cert:/certs:ro\nnamed:/data',
    env: 'A=1\n# comment\nB=x=y',
    command: 'redis-server --save ""'
  }, '/work')

  assert.equal(run.detach, true)
  assert.deepEqual(run.env, {A: '1', B: 'x=y'})
  assert.deepEqual(run.args, [
    'run', '--quiet', '--detach',
    '--network', 'github_network_abc', '--network-alias', 'redis',
    '--volume', '/work/redis-cert:/certs:ro', '--volume', 'named:/data',
    '--env', 'A', '--env', 'B',
    'redis:8-alpine', 'redis-server', '--save', ''
  ])
})

test('buildRun runs to completion without a network', () => {
  const run = buildRun({image: 'alpine', name: 'x', ports: '9200:9200', detach: 'false', options: '-w /src'}, '/work')
  assert.equal(run.detach, false)
  assert.deepEqual(run.args, ['run', '--quiet', '--rm', '--publish', '9200:9200', '-w', '/src', 'alpine'])
})

test('buildRun rejects a missing image and malformed env', () => {
  assert.throws(() => buildRun({}, '/work'), /image input is required/)
  assert.throws(() => buildRun({image: 'a', env: 'NOPE'}, '/work'), /KEY=VALUE/)
})
