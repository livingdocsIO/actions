import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buildRun, imageName, pickJobNetwork, serviceEntry, split} from './args.mjs'

test('imageName takes the repository without registry, path, tag or digest', () => {
  assert.equal(imageName('redis'), 'redis')
  assert.equal(imageName('redis:8-alpine'), 'redis')
  assert.equal(imageName('livingdocs/postgres:18.0'), 'postgres')
  assert.equal(imageName('localhost:5000/team/elasticsearch:9.3.0'), 'elasticsearch')
  assert.equal(imageName('alpine@sha256:abc'), 'alpine')
})

test('buildRun aliases a detached container by its image, a one-off only by name', () => {
  const detached = buildRun({image: 'elasticsearch:9.3.0', network: 'net'}, '/work')
  assert.equal(detached.name, 'elasticsearch')
  assert.deepEqual(detached.args.slice(3, 7), [
    '--network',
    'net',
    '--network-alias',
    'elasticsearch'
  ])

  const oneOff = buildRun({image: 'redis:8-alpine', network: 'net', detach: 'false'}, '/work')
  assert.ok(!oneOff.args.includes('--network-alias'))
  const named = buildRun(
    {image: 'redis:8-alpine', name: 'cli', network: 'net', detach: 'false'},
    '/work'
  )
  assert.ok(named.args.includes('cli'))
})

test('pickJobNetwork finds the one job network', () => {
  assert.equal(
    pickJobNetwork(['bridge', 'github_network_abc', 'host', 'none', '']),
    'github_network_abc'
  )
  assert.equal(pickJobNetwork(['bridge', 'host', 'none']), '')
  assert.throws(
    () => pickJobNetwork(['github_network_a', 'github_network_b']),
    /pass the network input/
  )
})

test('serviceEntry maps published ports like job.services', () => {
  const inspected = {
    '9200/tcp': [
      {HostIp: '0.0.0.0', HostPort: '9201'},
      {HostIp: '::', HostPort: '9201'}
    ],
    '9300/tcp': null
  }
  assert.deepEqual(serviceEntry('elasticsearch', 'abc', 'net', inspected), {
    elasticsearch: {id: 'abc', network: 'net', ports: {9200: '9201'}}
  })
  assert.deepEqual(serviceEntry('redis', 'abc', '', null), {
    redis: {id: 'abc', network: '', ports: {}}
  })
})

test('split keeps quoted and empty arguments', () => {
  assert.deepEqual(split('redis-server --save "" --tls-port 6379 --port 0'), [
    'redis-server',
    '--save',
    '',
    '--tls-port',
    '6379',
    '--port',
    '0'
  ])
  assert.deepEqual(split(`sh -c 'echo "a b"' x\\ y`), ['sh', '-c', 'echo "a b"', 'x y'])
  assert.deepEqual(split('  '), [])
  assert.throws(() => split('echo "open'), /Unterminated/)
})

test('buildRun detaches onto the network with an alias', () => {
  const run = buildRun(
    {
      image: 'redis:8-alpine',
      name: 'redis',
      network: 'github_network_abc',
      volumes: './redis-cert:/certs:ro\nnamed:/data',
      env: 'A=1\n# comment\nB=x=y',
      command: 'redis-server --save ""'
    },
    '/work'
  )

  assert.equal(run.detach, true)
  assert.deepEqual(run.env, {A: '1', B: 'x=y'})
  assert.deepEqual(run.args, [
    'run',
    '--quiet',
    '--detach',
    '--network',
    'github_network_abc',
    '--network-alias',
    'redis',
    '--volume',
    '/work/redis-cert:/certs:ro',
    '--volume',
    'named:/data',
    '--env',
    'A',
    '--env',
    'B',
    'redis:8-alpine',
    'redis-server',
    '--save',
    ''
  ])
})

test('buildRun runs to completion without a network', () => {
  const run = buildRun(
    {image: 'alpine', name: 'x', ports: '9200:9200', detach: 'false', options: '-w /src'},
    '/work'
  )
  assert.equal(run.detach, false)
  assert.deepEqual(run.args, [
    'run',
    '--quiet',
    '--rm',
    '--publish',
    '9200:9200',
    '-w',
    '/src',
    'alpine'
  ])
})

test('buildRun rejects a missing image and malformed env', () => {
  assert.throws(() => buildRun({}, '/work'), /image input is required/)
  assert.throws(() => buildRun({image: 'a', env: 'NOPE'}, '/work'), /KEY=VALUE/)
})
