import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import * as NodeURL from "node:url";
import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";

const TEST_EXCLUDE = [
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/.{idea,git,cache,output,temp}/**",
];

// Directories whose tests belong to a package's own test config. The Worker's
// own tests run on node:test (`vp run test`), not here.
const TEST_CONFIG_PACKAGES: string[] = [];
// `vp test run <file>` from the repo root hands each file to its package's
// config. Packages that borrow this config (`--config ../../vite.config.ts`) run
// from their own directory, as CI does, so they keep one plain project.
const isRepoRootTestRun = process.cwd() === import.meta.dirname;

// Setting up every package's project costs 5-20 s; a run that names test files
// only needs the projects that own them.
const ownedTestProjects = await (async () => {
  const files = isRepoRootTestRun ? await cliTestFiles() : undefined;
  if (!files) return undefined;
  const owner = (file: string) => {
    return TEST_CONFIG_PACKAGES.find((dir) => file.startsWith(`${dir}/`)) ?? "root";
  };
  return new Set(files.map(owner));
})();
const includesTestProject = (project: string) => ownedTestProjects?.has(project) ?? true;

const taskCacheConfig = { scripts: false };

export default defineConfig({
  run: {
    cache: taskCacheConfig,
    tasks: {
      ...cachedTestTasks(process.env.TWO_GO_LINKS_CACHED_TESTS),
    },
  },
  test: {
    environment: "node",
    // Fixture subprocesses must not inherit the outer task runner’s cache policy.
    env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "" },
    exclude: TEST_EXCLUDE,
    hookTimeout: 60_000,
    testTimeout: 60_000,
    allowOnly: !process.env.CI,
    // Flaky tests are fixed, not retried.
    retry: 0,
    fakeTimers: {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
        "Date",
        "performance",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
      ],
    },
    ...(isRepoRootTestRun
      ? {
          projects: [
            ...TEST_CONFIG_PACKAGES.filter(includesTestProject),
            ...(includesTestProject("root")
              ? [
                  {
                    extends: true,
                    test: {
                      name: "root",
                      exclude: [
                        ...TEST_EXCLUDE,
                        ...TEST_CONFIG_PACKAGES.map((dir) => `${dir}/**`),
                        "test/**",
                      ],
                    },
                  },
                ]
              : []),
          ],
        }
      : {}),
  },
  staged: {
    // In order, so lint reads the formatted file. CI lint failures cost a full round trip.
    "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
  },
  fmt: {
    ignorePatterns: [
      ".repos/**",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/.wrangler/**",
      // scripts/redirect-release.mjs reads it with JSON.parse; trailing commas break releases.
      "wrangler.jsonc",
    ],
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: [
      ".repos",
      ".repos/**",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
    ],
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-two/index.ts"],
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "two/no-low-value-comments": "error",
      "two/no-polling-loop-in-tests": "error",
      "two/no-real-time-wait-in-tests": "error",
      "two/no-test-in-loop": "error",
      "two/no-test-timeout-or-unreasoned-skip": "error",
      "two/no-wall-clock-in-tests": "error",
      "two/require-suppression-reason": "error",
    },
    overrides: [
      {
        // Blueprint-owned workflow scripts. Fix them in the repo blueprint, then delete this override.
        files: [".github/scripts/**"],
        rules: {
          "eslint/no-unused-vars": "warn",
          "two/no-low-value-comments": "warn",
        },
      },
      {
        // The blueprint imports node:url for repos with a resolve block; this repo has none.
        files: ["vite.config.ts"],
        rules: { "eslint/no-unused-vars": "warn" },
      },
    ],
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: false,
      typeCheck: false,
    },
  },
});
