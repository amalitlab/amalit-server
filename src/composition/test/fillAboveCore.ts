/**
 * Every module above `core` fills what it provides, for a test at the `all` level (hadron-server#6897): the handlers and
 * slots `platform`, `proj`, `billing`, `analytics`, `chatbot`, `team` and `tools/gh` give the registers below them, under the
 * composition's names (`src/composition/hooks.ts`), then the composition's own (`fillComposition.ts`). This file only calls the fillers in order. `registerHooks.ts` loads this file for every test unless
 * `AMALIT_TEST_FILLERS` chooses the `core` level (`fillerLevel.ts`); `core`'s own fillers are `core/test/fill.ts`.
 *
 * The rule of the setup holds here: **the handlers load their module when first called, never when this file is
 * imported**, because a module a setup file imports is evaluated before a test's `vi.mock` calls take effect. The
 * header of the old single setup file said it at length: a test that mocks something a cascade imports (the alias
 * writer in `core/lib/urnAlias.js`, for one) would silently get the real one.
 */
import { fillPlatformForTests } from '../../modules/platform/test/fill.js';
import { fillProjForTests } from '../../modules/proj/test/fill.js';
import { fillTeamForTests } from '../../modules/team/test/fill.js';
import { fillBillingForTests } from '../../modules/billing/test/fill.js';
import { fillChatbotForTests } from '../../modules/chatbot/test/fill.js';
import { fillAnalyticsForTests } from '../../modules/analytics/test/fill.js';
import { fillFedForTests } from '../../modules/fed/test/fill.js';
import { fillGhForTests } from '../../tools/gh/test/fill.js';
import { fillCompositionForTests } from './fillComposition.js';

// `platform`'s own fillers first, as they were registered first in this file: the order of a register's providers
// is the order they are filled in (`core`'s `urnKinds` lists `platform`, then `proj`). Platform's are in `platform/test/fill.ts`.
fillPlatformForTests();
// `proj`'s own fillers next, in `proj/test/fill.ts`: `core`'s `urnKinds` lists `platform`, then `proj`.
fillProjForTests();
// `team`'s own fillers last, after `platform`'s and `proj`'s, in `team/test/fill.ts`: it provides to `core`, `platform` and `proj`, all filled before.
fillTeamForTests();
// `billing`'s own fillers next, in `billing/test/fill.ts`: it provides to `auth` and `core` and to the cleanup register.
fillBillingForTests();
// `chatbot`'s own filler next, in `chatbot/test/fill.ts`: it provides `core`'s `containerParents`.
fillChatbotForTests();

// `analytics`' own fillers next, in `analytics/test/fill.ts`: it provides the cleanup step `writesToFinish` and `core`'s `nodesUsed`.
fillAnalyticsForTests();
// `tools/gh`'s own fillers next, in `tools/gh/test/fill.ts`: it provides `core`'s `nodesMoved` and `memoryGitFields`.
fillGhForTests();

// `fed`'s own fillers, in `fed/test/fill.ts`: it provides `auth`'s registry slots.
fillFedForTests();

// The composition's own fillers last, in `fillComposition.ts`: the slots no module's fill file can hold (#8153).
fillCompositionForTests();
