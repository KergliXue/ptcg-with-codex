import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import codes from './cards.json';
import descriptions from './cards-chs.json';

const art = resolve(import.meta.dir, '../packages/play/src/assets/practice-card-art');

function format(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.subarray(-8, -4).toString('ascii') === 'IEND') return 'png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) + 8 === bytes.length) return 'webp';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217) return 'jpg';
  throw Error('卡图格式错误或文件不完整');
}

// NodeCG stores WebP data under .png filenames. Keep the original bytes.
// Check the entire source before switching the index used by the practice server.
export async function importNodeCG(source, output = art) {
  const index = {};
  const images = new Map();
  const errors = [];
  for (const [key, code] of Object.entries(codes)) {
    const { id } = descriptions[key];
    try {
      const bytes = await readFile(join(source, id + '.png'));
      const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      const file = `chs-${id.replaceAll('.', '_')}-${digest}.${format(bytes)}`;
      if (images.has(file) || index[code]) throw Error('重复映射');
      images.set(file, bytes);
      index[code] = file;
    } catch (error) {
      errors.push(`${key} (${id}): ${error.message}`);
    }
  }
  if (errors.length) throw Error(errors.join('\n'));
  await mkdir(output, { recursive: true });
  for (const [file, bytes] of images) await writeFile(join(output, file), bytes);
  const pending = join(output, randomUUID() + '.tmp');
  await writeFile(pending, JSON.stringify(index, null, 2) + '\n');
  await rename(pending, join(output, 'index.json'));
  return index;
}

if (import.meta.main) {
  if (!process.argv[2]) throw Error('用法 bun practice/import-nodecg.mjs <card_img_chs 目录>');
  const index = await importNodeCG(resolve(process.argv[2]));
  console.log(`已导入 ${Object.keys(index).length} 张简中卡图到 ${art}`);
}
