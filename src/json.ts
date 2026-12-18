import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function parseJson(filename: string, text: string) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error instanceof Error) {
      error.message = `${filename}: ${error.message}`;
    }
    throw error;
  }
}

export async function readJson(filename: string) {
  return parseJson(filename, await readFile(filename, 'utf8'));
}

export function readJsonSync(filename: string) {
  return parseJson(filename, readFileSync(filename, 'utf8'));
}

export async function writeJson(
  filename: string,
  value: unknown,
): Promise<void> {
  const text = JSON.stringify(value, null, 2);
  if (text === undefined) {
    throw new TypeError(
      `Converting ${typeof value} value to JSON is not supported`,
    );
  }
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, text + '\n');
}
