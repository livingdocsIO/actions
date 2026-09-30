import {createReadStream, createWriteStream} from 'node:fs'
import {readdir, stat} from 'node:fs/promises'
import path from 'node:path'
import {crc32} from 'node:zlib'

// Traces, videos and screenshots are compressed already, so entries are
// stored, not deflated: zipping costs one copy and no CPU.
export async function zipDirectory(dir, out) {
  const files = (await readdir(dir, {recursive: true, withFileTypes: true}))
    .filter((d) => d.isFile())
    .map((d) => path.relative(dir, path.join(d.parentPath, d.name)))
    .sort()
  const stream = createWriteStream(out)
  const write = (buf) =>
    new Promise((resolve, reject) => stream.write(buf, (err) => (err ? reject(err) : resolve())))
  const central = []
  let offset = 0

  for (const rel of files) {
    const file = path.join(dir, rel)
    const {size} = await stat(file)
    if (size >= 0xffffffff) throw new Error(`${rel} is larger than a zip without zip64 holds`)
    let crc = 0
    for await (const chunk of createReadStream(file)) crc = crc32(chunk, crc)
    const name = Buffer.from(rel.split(path.sep).join('/'))

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(crc >>> 0, 14)
    local.writeUInt32LE(size, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    await write(local)
    await write(name)
    for await (const chunk of createReadStream(file)) await write(chunk)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt32LE(crc >>> 0, 16)
    entry.writeUInt32LE(size, 20)
    entry.writeUInt32LE(size, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, name)
    offset += local.length + name.length + size
    if (offset >= 0xffffffff) throw new Error(`${dir} is larger than a zip without zip64 holds`)
  }

  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  await write(directory)
  await write(end)
  await new Promise((resolve, reject) => stream.end((err) => (err ? reject(err) : resolve())))
  return files
}
