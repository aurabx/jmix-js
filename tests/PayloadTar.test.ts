import { PayloadEncryptor } from '../src/crypto/PayloadEncryptor.js';
import { PayloadDecryptor } from '../src/crypto/PayloadDecryptor.js';
import tar from 'tar-stream';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

async function buildTar(
  entries: { name: string; type?: 'file' | 'directory' | 'symlink'; body?: string; linkname?: string }[]
): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  pack.on('data', (c: Buffer) => chunks.push(c));
  const finished = new Promise<void>((resolve) => pack.on('end', resolve));
  for (const e of entries) {
    await new Promise<void>((resolve, reject) =>
      pack.entry(
        { name: e.name, type: e.type ?? 'file', linkname: e.linkname },
        e.body ?? '',
        (err?: Error | null) => (err ? reject(err) : resolve())
      )
    );
  }
  pack.finalize();
  await finished;
  return Buffer.concat(chunks);
}

describe('payload tar helpers', () => {
  let work: string;

  beforeEach(async () => {
    work = await fs.mkdtemp(path.join(os.tmpdir(), 'jmix-tar-'));
  });

  afterEach(async () => {
    await fs.rm(work, { recursive: true, force: true });
  });

  it('round-trips a nested directory under a prefix', async () => {
    const src = path.join(work, 'src');
    await fs.mkdir(path.join(src, 'dicom', 'series_1'), { recursive: true });
    await fs.writeFile(path.join(src, 'metadata.json'), '{"a":1}');
    const bin = Buffer.from([0, 1, 2, 253, 254, 255]);
    await fs.writeFile(path.join(src, 'dicom', 'series_1', 'img.dcm'), bin);

    const buf = await PayloadEncryptor.tarDirectory(src, 'payload');
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    await PayloadDecryptor.extractTar(buf, out);

    expect(await fs.readFile(path.join(out, 'payload', 'metadata.json'), 'utf-8')).toBe('{"a":1}');
    expect(await fs.readFile(path.join(out, 'payload', 'dicom', 'series_1', 'img.dcm'))).toEqual(bin);
  });

  it('handles many files and large content without stalling', async () => {
    const src = path.join(work, 'src');
    await fs.mkdir(src);
    const big = Buffer.alloc(3 * 1024 * 1024, 42);
    await fs.writeFile(path.join(src, 'big.bin'), big);
    for (let i = 0; i < 50; i++) await fs.writeFile(path.join(src, `f${i}.txt`), `file ${i}`.repeat(1000));

    const buf = await PayloadEncryptor.tarDirectory(src, 'payload');
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    await PayloadDecryptor.extractTar(buf, out);

    expect(big.equals(await fs.readFile(path.join(out, 'payload', 'big.bin')))).toBe(true);
    expect(await fs.readFile(path.join(out, 'payload', 'f49.txt'), 'utf-8')).toBe('file 49'.repeat(1000));
  });

  it('omits the prefix when none is given', async () => {
    const src = path.join(work, 'src');
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, 'a.txt'), 'hi');
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    await PayloadDecryptor.extractTar(await PayloadEncryptor.tarDirectory(src), out);
    expect(await fs.readFile(path.join(out, 'a.txt'), 'utf-8')).toBe('hi');
  });

  it('rejects entries that escape the destination directory', async () => {
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    const evil = await buildTar([{ name: '../escaped.txt', body: 'x' }]);
    await expect(PayloadDecryptor.extractTar(evil, out)).rejects.toThrow(/Unsafe path/);
    await expect(fs.access(path.join(work, 'escaped.txt'))).rejects.toThrow();
  });

  it('rejects absolute paths', async () => {
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    const target = path.join(work, 'abs.txt');
    const evil = await buildTar([{ name: target, body: 'x' }]);
    await expect(PayloadDecryptor.extractTar(evil, out)).rejects.toThrow(/Unsafe path/);
    await expect(fs.access(target)).rejects.toThrow();
  });

  it('skips symlinks and extracts directory entries', async () => {
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    const buf = await buildTar([
      { name: 'payload/', type: 'directory' },
      { name: 'payload/empty/', type: 'directory' },
      { name: 'payload/link', type: 'symlink', linkname: '/etc/passwd' },
      { name: 'payload/ok.txt', body: 'ok' },
    ]);
    await PayloadDecryptor.extractTar(buf, out);
    expect((await fs.stat(path.join(out, 'payload', 'empty'))).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(out, 'payload', 'ok.txt'), 'utf-8')).toBe('ok');
    await expect(fs.lstat(path.join(out, 'payload', 'link'))).rejects.toThrow();
  });

  it('rejects a corrupt archive', async () => {
    const out = path.join(work, 'out');
    await fs.mkdir(out);
    await expect(
      PayloadDecryptor.extractTar(Buffer.alloc(600, 7), out)
    ).rejects.toThrow();
  });
});
