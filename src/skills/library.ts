import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';

/**
 * Skills in the open Agent Skills format (agentskills.io): one folder per skill holding SKILL.md (YAML frontmatter
 * with `name` and `description`, then the instructions) and optionally `references/`, `scripts/` and `assets/`.
 * Who a skill is for goes in the spec's `metadata`: `metadata: { audiences: [merchant] }`; a skill without audiences
 * is for everyone.
 */
export interface Skill {
  name: string;
  description: string;
  audiences: string[];
  /** The frontmatter's `metadata`, as written (a product's own fields, such as a display title). */
  metadata: Record<string, unknown>;
  /** SKILL.md without its frontmatter. */
  body: string;
  /** Every file in the skill's folder, relative to it (`SKILL.md`, `references/tax.md`, …). */
  files: string[];
  /** The folder on disk. */
  dir: string;
}

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseSkill(dir: string, source: string): Omit<Skill, 'files' | 'dir'> {
  const folder = dir.split(sep).pop() ?? dir;
  const match = FRONTMATTER.exec(source);
  if (!match) throw new Error(`${folder}/SKILL.md: starts with --- YAML frontmatter ---`);
  const fields = (parseYaml(match[1]) ?? {}) as Record<string, unknown>;
  const name = String(fields.name ?? '');
  if (!NAME.test(name) || name.length > 64) throw new Error(`${folder}/SKILL.md: name is up to 64 lowercase letters, digits and hyphens`);
  if (name !== folder) throw new Error(`${folder}/SKILL.md: name must match its folder (${name})`);
  const description = String(fields.description ?? '').trim();
  if (!description || description.length > 1024) throw new Error(`${folder}/SKILL.md: description is 1 to 1024 characters`);
  const metadata = (fields.metadata ?? {}) as Record<string, unknown>;
  const audiences = Array.isArray(metadata.audiences) ? metadata.audiences.map(String) : typeof metadata.audiences === 'string' ? [metadata.audiences] : [];
  return { name, description, audiences, metadata, body: match[2].trim() };
}

function filesIn(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesIn(path));
    else out.push(path);
  }
  return out;
}

export class SkillLibrary {
  readonly skills: Skill[];

  constructor(skills: Skill[]) {
    this.skills = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Every skill folder under `root`. Throws on the first invalid skill, naming it. */
  static load(root: string): SkillLibrary {
    const skills: Skill[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = join(root, entry.name);
      const file = join(dir, 'SKILL.md');
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`${entry.name}: has no SKILL.md`);
      const parsed = parseSkill(dir, readFileSync(file, 'utf8'));
      skills.push({ ...parsed, dir, files: filesIn(dir).map(path => relative(dir, path).split(sep).join('/')).sort() });
    }
    return new SkillLibrary(skills);
  }

  for(audience?: string): Skill[] {
    return audience ? this.skills.filter(skill => !skill.audiences.length || skill.audiences.includes(audience)) : this.skills;
  }

  get(name: string, audience?: string): Skill | undefined {
    return this.for(audience).find(skill => skill.name === name);
  }

  /** The catalog for a prompt: one line per skill, name and description, and where to read it. */
  catalog(audience?: string, folder = '/skills'): string {
    const lines = this.for(audience).map(skill => `- ${skill.name}: ${skill.description}`);
    return [`Skills (read one with: cat ${folder}/<name>/SKILL.md):`, ...lines].join('\n');
  }

  search(words: string, audience?: string): Skill[] {
    const terms = words.toLowerCase().split(/\s+/).filter(Boolean);
    return this.for(audience)
      .map(skill => {
        const head = `${skill.name} ${skill.description}`.toLowerCase();
        const body = skill.body.toLowerCase();
        return { skill, score: terms.reduce((total, term) => total + (head.includes(term) ? 3 : 0) + (body.includes(term) ? 1 : 0), 0) };
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.skill);
  }

  /** The files to put in a computer for an audience: `<name>/<file>` → bytes, and a version hash of them all. */
  bundle(audience?: string): { files: Array<{ path: string; data: Buffer }>; version: string } {
    const hash = createHash('sha256');
    const files: Array<{ path: string; data: Buffer }> = [];
    for (const skill of this.for(audience)) {
      for (const file of skill.files) {
        const data = readFileSync(join(skill.dir, file));
        const path = `${skill.name}/${file}`;
        hash.update(path).update('\0').update(data).update('\0');
        files.push({ path, data });
      }
    }
    return { files, version: hash.digest('hex').slice(0, 16) };
  }
}
