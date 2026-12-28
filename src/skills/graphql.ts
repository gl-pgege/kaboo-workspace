import type { SkillLibrary } from './library';

/**
 * Skills as GraphQL, to mount in a product's schema (so its generated tool gets `skills list`, `skills get`,
 * `skills search` and `skill-uses record`). Framework-agnostic: SDL plus a plain resolver map; the product decides
 * the audience from who is asking and records uses where it keeps its activity log.
 */
export const SKILLS_SDL = /* GraphQL */ `
  "A skill: instructions an agent reads before a kind of task, in the Agent Skills format."
  type Skill {
    "The skill's name, its folder in /skills."
    name: String!
    "When to use it."
    description: String!
    "SKILL.md without its frontmatter."
    body: String!
    "The skill's files, relative to its folder (SKILL.md, references/…, scripts/…)."
    files: [String!]!
  }

  extend type Query {
    "The skills for whoever is asking: every one, or those matching the words."
    skills("Words to search for; every skill when left out." search: String): [Skill!]!
    "One skill by name; null when there is none for whoever is asking."
    skill("The skill's name." name: String!): Skill
  }

  extend type Mutation {
    "Record that a skill was used, for the activity log. Returns true."
    recordSkillUse("The skill's name." name: String!): Boolean!
  }
`;

export interface SkillsResolverOptions<Context> {
  library: SkillLibrary | (() => SkillLibrary);
  /** The audience of the caller (merchant, shopper…); undefined for every skill. */
  audienceOf: (context: Context) => string | undefined;
  /** Where the product records a skill's use. */
  recordUse?: (name: string, context: Context) => Promise<void>;
}

export function skillsResolvers<Context>(options: SkillsResolverOptions<Context>) {
  const library = () => (typeof options.library === 'function' ? options.library() : options.library);
  const view = (skill: ReturnType<SkillLibrary['for']>[number]) => ({ name: skill.name, description: skill.description, body: skill.body, files: skill.files });
  return {
    Query: {
      skills: (_: unknown, args: { search?: string | null }, context: Context) => {
        const audience = options.audienceOf(context);
        return (args.search ? library().search(args.search, audience) : library().for(audience)).map(view);
      },
      skill: (_: unknown, args: { name: string }, context: Context) => {
        const skill = library().get(args.name, options.audienceOf(context));
        return skill ? view(skill) : null;
      },
    },
    Mutation: {
      recordSkillUse: async (_: unknown, args: { name: string }, context: Context) => {
        if (!library().get(args.name, options.audienceOf(context))) throw new Error(`No skill "${args.name}"`);
        await options.recordUse?.(args.name, context);
        return true;
      },
    },
  };
}
