/** #7519: the composition's import pins read every form of import, with the TypeScript parser. */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import ts from 'typescript';
import { importsOf, reaches, REPO } from './moduleImports.js';

const FILE = join(REPO, 'src/composition/probe.ts');
const read = (text: string, options?: ts.CompilerOptions) => importsOf(FILE, text, options);
const CORE = 'src/modules/core/module';

describe('#7519 importsOf', () => {
  it.each([
    ['a named import, under its own name when renamed', "import { a as b, c } from '../modules/core/module.js';", ['a', 'c']],
    ['a default import', "import d from '../modules/core/module.js';", ['default']],
    ['a re-export', "export { a as b } from '../modules/core/module.js';", ['a']],
    ['a star re-export', "export * from '../modules/core/module.js';", ['*']],
    ['a repository-root path', "import { a } from 'src/modules/core/module.js';", ['a']],
    ['a namespace import whose members are used later', "import * as x from '../modules/core/module.js';\nfunction f() { x.a(); x['b'](); const { c } = x; }", ['a', 'b', 'c']],
    ['a namespace import passed on', "import * as x from '../modules/core/module.js';\nuse(x);", ['*']],
    ['a template-literal import()', 'const { a } = await import(`../modules/core/module.js`);', ['a']],
    ['import() into a variable', "const x = await import('../modules/core/module.js');\nx.a();", ['a']],
    ['a member of an import()', "(await import('../modules/core/module.js')).a();", ['a']],
    ['import().then', "import('../modules/core/module.js').then((m) => m.a());", ['*']],
    ['require()', "const { a } = require('../modules/core/module.js');", ['a']],
    ['import in a type', "let x: import('../modules/core/module.js').A;", ['A']],
  ])('reads %s', (_label, text, names) => {
    expect(read(text)).toEqual([{ target: CORE, partial: false, names }]);
  });

  it('follows a path alias', () => {
    const options = { baseUrl: REPO, paths: { '#core/*': ['src/modules/core/*'] }, moduleResolution: ts.ModuleResolutionKind.Bundler };
    expect(read("import { a } from '#core/module.js';", options)).toEqual([{ target: CORE, partial: false, names: ['a'] }]);
  });

  it('reads a template with a value in it as reaching whatever its fixed head can', () => {
    const [i] = read('await import(`../modules/${name}/module.js`);');
    expect(i.partial).toBe(true);
    expect(reaches(i, 'src/modules/specs/')).toBe(true);
    expect(reaches(i, 'src/shared/')).toBe(false);
  });

  it('leaves a package as written and takes no string that is not an import', () => {
    expect(read("import { a } from 'graphql';\nconst s = \"from '../modules/core/module.js'\"; // import('../modules/specs/x.js')"))
      .toEqual([{ target: 'graphql', partial: false, names: ['a'] }]);
  });
});
