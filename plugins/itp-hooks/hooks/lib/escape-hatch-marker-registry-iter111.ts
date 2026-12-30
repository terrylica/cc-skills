/**
 * Marketplace-wide canonical registry of every escape-hatch marker token
 * a producer (any plugin's source file) may write to opt out of a specific
 * consumer hook's enforcement.
 *
 * # Why a registry exists (iter-111 rationale)
 *
 * Pre-iter-111, the marketplace had ~12 production escape-hatch markers
 * (`PROCESS-STORM-OK`, `FILE-SIZE-OK`, `BASH-LAUNCHD-OK`, `SSoT-OK`,
 * `INLINE-IGNORE-OK`, `CARGO-TTY-SKIP`/`CARGO-TTY-WRAP`,
 * `CWD-DELETE-OK`, `INIT-MONOLITH-OK`,
 * `PUEUE-LOCAL-OK`, etc.) scattered across producer files in 7+ plugins
 * (gmail-commander, calcom-commander, quality-tools,
 * statusline-tools, itp-hooks, agent-reach) with NO single document
 * answering the new-contributor's question:
 *
 *   "If I write `# FOO-OK` at the top of my file, will any hook
 *    actually recognize it — or will it silently fail to suppress?"
 *
 * The pre-iter-111 failure mode was particularly insidious: a typo like
 * `# PROCSS-STORM-OK` (missing the first `E`) would silently fail —
 * the consumer hook wouldn't see the marker, would block the operation,
 * and the operator would be confused why their "escape hatch" didn't work.
 * There was no static check catching the typo.
 *
 * # What this registry encodes
 *
 * Every PRODUCTION marker (i.e., a marker that a hook source file actually
 * reads via the iter-107 canonical helper) is declared here with the fields
 * below. Since 2026-10-21 (cc-skills#34) the live markers whose hooks still
 * detect them by hand (`includes` or a regex) are registered too, so the
 * generated reference is complete; their descriptions say so, and their
 * declared modes describe the hand-rolled check:
 *
 *   - `markerNameTokenIncludingSuffix`: exact spelling (UPPER-KEBAB-CASE
 *     by convention, except `SSoT-OK` which is grandfathered mixed-case)
 *   - `consumerHookSourceFileRelativePath`: which hook recognizes it
 *   - `caseSensitivityModeDeclaredAtConsumerCallSite`: CASE_SENSITIVE or
 *     CASE_INSENSITIVE — must match the configuration object passed to
 *     `hasFileWideEscapeHatchMarkerInContent` / `detectEscapeHatchMarkerCoveringTargetSourceLine`
 *     in the consumer hook
 *   - `windowSemanticsModeDeclaredAtConsumerCallSite`: SAME_LINE_ONLY |
 *     SAME_LINE_OR_PRECEDING_N_LINES | FILE_WIDE
 *   - `minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional`:
 *     0 if bare marker accepted, else the minimum char count enforced
 *     (e.g., SKILL-PLUGIN-ROOT-OK requires ≥10-char reason)
 *   - `humanReadableEscapeHatchDescriptionForOperatorDocumentation`:
 *     plain-English explanation an operator can read
 *
 * # What this registry intentionally does NOT cover
 *
 * - **Audit markers** (e.g., `WILDCARD-MATCHER-OK`,
 *   `STOP-HOOK-ADDITIONAL-CONTEXT-OK`, `HOOK-OUTPUT-SIZE-CAP-OK`,
 *   `POSTTOOLUSE-RAW-STDOUT-OK`,
 *   `SPAWN-SYNC-OK`, `TRUNCATION-OK`, `ORDERING-OK`,
 *   `ESCAPE-HATCH-AUDIT-OK`, `FAST-PATH-OK`): these are read by `tasks/`
 *   audit tasks (not hooks) via bash/grep — they're a different lifecycle
 *   layer. Iter-112+ may extend this registry to cover them.
 * - **Test-fixture markers** (e.g., `FOO-OK`, `BAR-OK`, `BAZ-OK`,
 *   `QUX-OK`, `FOO-TTY-SKIP`, `FOO-TTY-WRAP`): synthetic strings used
 *   only by the iter-107/iter-108/iter-110 probe scripts. The iter-111
 *   typo audit ignores test files entirely.
 *
 * # How the iter-111 typo audit uses this
 *
 * The audit task
 * `tasks/hook-lint/marker-typos.sh`
 * greps the marketplace for `[A-Z][A-Z0-9-]+-(OK|SKIP|WRAP)` tokens in
 * **producer files** (anything not in `plugins/itp-hooks/hooks/` and not
 * in `tasks/`) and verifies each appears in this registry. Unknown tokens
 * are reported as potential typos — the operator can either fix the typo
 * or register a new legitimate marker here.
 *
 * # When adding a new escape-hatch marker
 *
 * 1. Add the consumer-side detection call in the hook source file using
 *    `hasFileWideEscapeHatchMarkerInContent(...)` or
 *    `detectEscapeHatchMarkerCoveringTargetSourceLine(...)` from
 *    `./escape-hatch-marker-detection-iter107.ts`.
 * 2. Add an entry to `MARKETPLACE_WIDE_ESCAPE_HATCH_PRODUCER_MARKER_CANONICAL_REGISTRY`
 *    below with all fields populated.
 * 3. Add the consumer hook to the iter-110 canonical-cohort array in
 *    `tasks/hook-lint/escape-hatch-cohort.sh`.
 * 4. Document the marker in `docs/HOOKS.md` under the relevant hook's section.
 *
 * # When removing a marker (deprecation)
 *
 * 1. Remove the consumer-side detection call.
 * 2. Remove the entry here.
 * 3. Remove from the iter-110 canonical-cohort array.
 * 4. Sweep the marketplace for stale producer comments that reference the
 *    removed marker (the iter-111 audit catches this automatically).
 */

import type {
  EscapeHatchMarkerCaseSensitivityMode,
  EscapeHatchMarkerWindowSemanticsMode,
} from "./escape-hatch-marker-detection-iter107.ts";

export interface MarketplaceWideEscapeHatchProducerMarkerCanonicalRegistryEntry {
  /**
   * Exact marker spelling INCLUDING the suffix (`-OK`, `-SKIP`, or `-WRAP`).
   * Must match the `markerNameTokenIncludingSuffix` passed to the helper
   * at the consumer call site.
   */
  readonly markerNameTokenIncludingSuffix: string;

  /**
   * Repo-root-relative path to the hook source file that READS this marker
   * via the iter-107 canonical helper. The iter-111 audit can use this to
   * verify the consumer actually imports the helper.
   */
  readonly consumerHookSourceFileRelativePath: string;

  /**
   * Must match the `caseSensitivityMode` field on the configuration object
   * passed to the helper at the consumer call site. Operators relying on
   * lowercase markers (e.g., legacy `# process-storm-ok`) need this set to
   * `"CASE_INSENSITIVE"`; UPPER-KEBAB-CASE convention markers should be
   * `"CASE_SENSITIVE"` (the helper's default).
   */
  readonly caseSensitivityModeDeclaredAtConsumerCallSite: EscapeHatchMarkerCaseSensitivityMode;

  /**
   * Must match the `windowSemanticsMode` field on the configuration object
   * passed to the helper at the consumer call site.
   */
  readonly windowSemanticsModeDeclaredAtConsumerCallSite: EscapeHatchMarkerWindowSemanticsMode;

  /**
   * For markers that require a justification reason after a colon
   * (e.g., `SKILL-PLUGIN-ROOT-OK: documents the variable itself`),
   * the minimum number of characters required after the colon. 0 means
   * bare marker is accepted (no reason needed).
   */
  readonly minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: number;

  /**
   * Plain-English description an operator can read to understand what
   * the marker opts them out of. Used by the iter-111 audit's helpful-
   * error output and by future operator documentation generators.
   */
  readonly humanReadableEscapeHatchDescriptionForOperatorDocumentation: string;
}

/**
 * Canonical registry — single source of truth for every marketplace
 * production escape-hatch marker.
 *
 * Register every new marker here before its consumer hook ships — the
 * marker-typo audit fails the release otherwise. Registration is also what
 * generates `docs/marketplace-escape-hatch-marker-reference.md`, so an
 * unregistered marker is invisible to operators looking for the way out.
 */
export const MARKETPLACE_WIDE_ESCAPE_HATCH_PRODUCER_MARKER_CANONICAL_REGISTRY: ReadonlyArray<MarketplaceWideEscapeHatchProducerMarkerCanonicalRegistryEntry> =
  [
    {
      markerNameTokenIncludingSuffix: "BASH-LAUNCHD-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-native-binary-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a bash-shebang script OR a plist `/bin/bash` ProgramArguments reference in a macOS launchd file (~/.claude/automation/, ~/Library/LaunchAgents/, ~/Library/LaunchDaemons/) — the hook normally requires a compiled native binary so System Settings > Login Items shows the executable's actual name instead of generic 'bash'. Accepted in plist files as `<!-- BASH-LAUNCHD-OK -->`.",
    },
    {
      markerNameTokenIncludingSuffix: "CARGO-TTY-SKIP",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-cargo-tty-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Opt OUT of cargo-tty-guard's automatic PUEUE-wrapping of `cargo bench/test/build` commands. Use when the operator has confirmed there is no TTY-suspension risk (e.g., cargo invocation already redirects stdin) — the guard will pass the command through unchanged instead of redirecting to PUEUE.",
    },
    {
      markerNameTokenIncludingSuffix: "CARGO-TTY-WRAP",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-cargo-tty-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Opt IN to cargo-tty-guard's PUEUE-wrapping even when the heuristic doesn't trigger automatically. Used when the operator knows their cargo invocation will inherit a contested TTY and wants the daemon path explicitly.",
    },
    {
      markerNameTokenIncludingSuffix: "CHROME-DEBUG-PORT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-chrome-debug-port-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the Chrome remote-debugging launch guard (pretooluse-chrome-debug-port-guard.ts), which DENIES a Bash browser launch in three deterministic cases: a `--remote-debugging-port` / `--remote-debugging-pipe` launch carrying no `--user-data-dir`; one whose `--user-data-dir` IS the platform default profile root (macOS `Library/Application Support/Google/Chrome`, Linux `.config/google-chrome`, Windows `AppData\\Local\\Google\\Chrome\\User Data`, plus the Chromium variants); or a `--remote-debugging-address` bound anywhere other than loopback. The first two are dead on arrival since Chrome 136, which refuses remote debugging on the default user-data directory so that CDP-attaching malware cannot decrypt the real profile's cookies and passwords; the third hands full browser control to the network. A JUSTIFICATION IS MANDATORY: write `CHROME-DEBUG-PORT-OK: <reason>` with at least 10 characters. The guard already requires a positive browser-launch signal and vetoes on inspector/terminator verbs, so `pkill -f remote-debugging-port=9222`, `ps aux | grep`, and `curl http://127.0.0.1:9222/json/version` are allowed without any marker — if you are reaching for this marker to unblock one of those, the guard has a bug and the right fix is a test, not an opt-out. Legitimate uses are narrow: pinning an old Chrome (<136) where the default profile still works, driving a non-Chromium binary that merely shares the flag spelling, or a fixture in this guard's own test suite. Knowledge SSoT: ~/.claude/skills/browser-automation/references/doctrine.md.",
    },
    {
      markerNameTokenIncludingSuffix: "CROWN-JEWEL-PLAIN-OK",
      consumerHookSourceFileRelativePath:
        "plugins/devops-tools/hooks/posttooluse-crown-jewel-plain-keychain-nudge.sh",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the devops-tools PostToolUse nudge that steers a crown-jewel `security add-generic-password … -T /usr/bin/security` write toward a crown-strict vault scope (Secure Enclave + offline recovery key, never in the plain Keychain). Add CROWN-JEWEL-PLAIN-OK to the command when storing the secret in the plain agent-readable tier is intentional (e.g., a narrow automation token).",
    },
    {
      markerNameTokenIncludingSuffix: "CWD-DELETE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/cwd-deletion-patterns.mjs",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a bash command that the cwd-deletion-guard would otherwise block as a CWD-deleting `rm -rf` (or equivalent). Used when the operator has verified the rm target is safe (e.g., target is a sibling, not the CWD itself, and the regex false-positives).",
    },
    {
      markerNameTokenIncludingSuffix: "FGPAT-REMINDER-OK",
      consumerHookSourceFileRelativePath:
        "plugins/gh-tools/hooks/userpromptsubmit-fine-grained-pat-reminder.sh",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the gh-tools UserPromptSubmit reminder that nudges toward the gh-fine-grained-pat skill when a prompt shows GitHub token-creation intent. Add FGPAT-REMINDER-OK anywhere in the prompt when you deliberately do not want the skill reminder injected.",
    },
    {
      markerNameTokenIncludingSuffix: "FILE-SIZE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-file-size-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a file to exceed file-size-guard's per-extension warn/block thresholds. Default marker token; can be overridden per-project via `.claude/file-size-guard.json` `escapeComment` field — but the helper always runs in CASE_SENSITIVE mode (substring match on the literal token, regardless of marker spelling).",
    },
    {
      markerNameTokenIncludingSuffix: "INIT-MONOLITH-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pyi-stub-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow top-level `class`/`def`/decorator definitions in a Python `__init__.py` or `__init__.pyi` file. The hook normally enforces PEP 561 + clean-package-structure (init files MUST be thin re-export layers); this opt-out covers legitimate cases like temporary scaffolding or libraries that genuinely require the monolith shape.",
    },
    {
      markerNameTokenIncludingSuffix: "INLINE-IGNORE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/code-correctness-guard.sh",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "SAME_LINE_ONLY",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        // Description intentionally paraphrases the four suppression
        // directive families WITHOUT spelling out their literal comment
        // syntax. Spelling them out would trip two separate hooks at the
        // same time: (1) biome-lint parses any literal "biome" + "ignore"
        // adjacency as a suppression-directive attempt and errors when the
        // category name doesn't validate, and (2) code-correctness-guard.sh
        // grep-scans for the literal directive substrings as a separate
        // audit pass with no awareness of the iter-107 SAME_LINE_ONLY
        // helper semantics. Operators consulting this description should
        // refer to the consumer hook's own docstring for exact syntax.
        "Allow a single inline lint-suppression comment (covering the four families: Python ruff suppressions, Python ty type-checker suppressions, ESLint per-line and per-block suppressions, and the Bun-ecosystem fast-linter suppressions) on the SAME LINE as this marker. Used when a tool/library limitation genuinely requires the suppression — config-file-level suppression in ruff/ty/oxlint/biome configuration files is still strongly preferred when possible.",
    },
    {
      markerNameTokenIncludingSuffix: "INVENTED-FALLBACK-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-invented-fallback-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a deliberate hard-coded fallback display value (Unknown / N/A / ? parameter-expansion defaults, nullish/or/jq-alternative fallbacks) that the official-values policy (operator directive 2026-06-11) would otherwise nudge about. Use ONLY for intentional diagnostic markers documented by an in-file legend — the preferred alternatives are omitting the token when data is absent, rendering the official value/error verbatim, or citing the SSoT for a duplicated-by-necessity constant.",
    },
    {
      markerNameTokenIncludingSuffix: "SKILL-PLUGIN-ROOT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-skill-plugin-root-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        // Backslash-escaped `\${...}` inside a template string prevents biome's
        // noTemplateCurlyInString lint from misreading the bash-style env-var
        // reference as an unintended interpolation placeholder.
        `Allow skill markdown (any \`.md\` under a \`skills/\` directory) to reference \`CLAUDE_PLUGIN_ROOT\` in a shape the runtime cannot honor — the bare \`$CLAUDE_PLUGIN_ROOT\` spelling, the \`\${CLAUDE_PLUGIN_ROOT:-fallback}\` form, or the braced form on a non-manifest line. Intended for documentation ABOUT the variable (path-patterns.md, advanced-topics.md, lifecycle-reference.md, hook-templates.md) and for diagnostic blocks that probe for it deliberately. REQUIRES a ≥10-character reason after the colon (e.g., \`SKILL-PLUGIN-ROOT-OK: the canonical teaching doc for this variable\`). FILE_WIDE: one marker anywhere in the file exempts the whole file, and on Edit the marker is honored from the on-disk copy too.`,
    },
    {
      markerNameTokenIncludingSuffix: "STALE-CHECKOUT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/gh-tools/hooks/pretooluse-stale-checkout-claim-guard.mjs",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the gh-tools PreToolUse guard that DENIES `gh issue|pr create/edit/comment` when this checkout last fetched more than 2 hours ago. The guard measures the mtime of `<git-dir>/FETCH_HEAD`, not commits-behind: commits-behind is computed against `@{u}`, a local ref only as fresh as the last fetch, so a week-stale checkout reports zero and is maximally wrong, and a true count would need a network call in the interactive path. A clone that has NEVER fetched is treated as maximally stale rather than as fine. It exists because example-org/research-repo#785 publicly asserted that a function existed only as copy-pasted evidence copies, from a checkout 47 commits behind; the grep was correct and the tree was old, and a reviewer found it. Add STALE-CHECKOUT-OK to the command when the text being published makes no claim about repository state — plenty of issue and PR prose does not, and the author is the only one who can tell. No reason string is required: the guard is about a factual precondition, not a judgement call, so demanding prose would train the operator to write filler.",
    },
    {
      markerNameTokenIncludingSuffix: "MANUAL-PAT-PAGE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/gh-tools/hooks/posttooluse-manual-pat-page-nudge.sh",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the gh-tools PostToolUse nudge that fires when a Bash command opens GitHub's token settings page by hand (open/curl/xdg-open of .../settings/personal-access-tokens or .../settings/tokens). Add MANUAL-PAT-PAGE-OK to the command when the manual open is intentional.",
    },
    {
      markerNameTokenIncludingSuffix: "LEAK-TAXONOMY-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-leakage-taxonomy-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the once-per-session temporal-leakage taxonomy reminder (posttooluse-leakage-taxonomy-reminder.ts). The reminder fires when a Write/Edit of a text file writes language that ADJUDICATES leakage, and injects the five-category card (CB accept, PT accept-with-declaration, BP reject until exact records removed, EC reject as OOS, DN reject for that decision time) so the verdict is classified rather than flattened to \"leaky, therefore reject\". Detection is two-tiered on both sides: a DOMAIN leak term (look-ahead/lookahead/data-snooping/non-causal/acausal/contaminat*/leakage/CAT-[123]/prefix-invariance/qualified compounds such as `data leak`) fires against either a DECISIVE verdict word (falsif*/refut*/reject*/condemn*/manufactur*/spurious/overstat*/`no edge`/`not genuine`/rule out) within 200 characters or a WEAK one (fail*/invalid family/discard*/dismiss*/fatal*/artifact/collaps*/inflat*/`coin flip`) within 80, while a GENERIC bare `leak*` fires only against a DECISIVE word within 100. A ±80-character sense window additionally discards any leak hit whose neighbourhood names a non-temporal sense (memory/goroutine/descriptor, relu/torch, one-token/parser, filtfilt/zero-phase, water/gasket, `the press`/memo, gitleaks/credential), so a LeakyReLU import cannot spend the session's single reminder. Add a comment containing LEAK-TAXONOMY-OK (any comment style, e.g. `<!-- LEAK-TAXONOMY-OK -->`) when the document already applies the taxonomy, quotes someone else's verdict, or is the doctrine itself. The marker is honored from the edited fragment OR anywhere in the post-edit file — the whole-file arm is a real post-match file read, which is what keeps an ordinary Edit of the marker-bearing doctrine spoke from firing the hook on its own doctrine. Note this is a NON-BLOCKING context injection, never a deny — a guard that ruled out on suspicion would commit the over-ruling-out error the doctrine exists to prevent, so the marker only silences noise, it never unblocks work. Doctrine SSoT: ~/.claude/leakage-taxonomy-CLAUDE.md.",
    },
    {
      markerNameTokenIncludingSuffix: "SECRET-SCAN-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-secret-exposure-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the live-credential exposure guard (pretooluse-secret-exposure-guard.ts), which HARD-BLOCKS a Write/Edit whose new content matches one of three high-confidence credential shapes: a BotFather Telegram token (`<8-10 digit id>:AA<32+ chars>`), a bare 30-character mixed-alphanumeric token sitting within ±80 characters of a PUSHOVER / app_token / user_key / api_token cue, or an enumerated secret-manager provisioning command (`doppler secrets set`, `op item create|edit`, `vault set|put`, `gh secret set`, `wrangler secret put`, `aws secretsmanager …`, `security add-generic-password`) carrying a ≥16-character literal value that is not a recognized placeholder. Unlike almost every other marker in this registry, a JUSTIFICATION IS MANDATORY: write `SECRET-SCAN-OK: <reason>` with at least 10 characters of reason. That asymmetry is deliberate — in the 23-repo audit that motivated the guard, every leaked credential was accompanied by the belief that it was an example, so a bare marker would reproduce the exact failure. Legitimate uses are narrow: a synthetic fixture in this guard's own test suite, or a genuinely revoked value quoted in a post-mortem. If the value was ever live, the correct action is not this marker — it is to remove the value and ROTATE the credential.",
    },
    {
      markerNameTokenIncludingSuffix: "PII-SCAN-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-pii-exposure-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the third-party-PII exposure reminder (posttooluse-pii-exposure-reminder.ts) for a docs/config file. The reminder fires when a Write/Edit leaves an email address at a real routable domain, or a telephone number, in a .md/.txt/.yaml/.toml/.json-class file — the shape that put a contact's real name, business email and phone back into the published tree six days after an eleven-agent scrub removed them. Add a comment containing PII-SCAN-OK (any comment style, e.g. `<!-- PII-SCAN-OK -->`) when the contact data is intentional: a public maintainer address, an RFC or paper author, a quoted upstream document, or a vendor's published support line. No reason is required, because unlike a credential, deliberately published contact information is an ordinary and defensible thing for a repo to contain. Note this marker only silences a NON-BLOCKING reminder — the reminder never denies or undoes the edit, so the marker removes noise, it never unblocks work. Its blocking sibling for the credential half of the same incident uses SECRET-SCAN-OK, which does require a reason.",
    },
    {
      markerNameTokenIncludingSuffix: "MD-TABLE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-markdown-table-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the per-edit GFM table structural guard (posttooluse-markdown-table-guard.ts) for a markdown file. The guard reminds Claude when a `.md` table will render as raw text — unescaped `|` inflating a row's cell count, header/separator column mismatch, an indented (code-block) table, or an alignment token in a data row. Add a comment containing MD-TABLE-OK (any comment style, e.g. `<!-- MD-TABLE-OK -->`) when a flagged table is intentional. NOTE: this only silences the per-edit reminder; the Stop-hook prettier gate still refuses to auto-format a structurally-broken table to avoid corrupting it.",
    },
    {
      markerNameTokenIncludingSuffix: "MD-HARD-WRAP-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-markdown-hard-wrap-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the net-new markdown hard-wrap reminder (posttooluse-markdown-hard-wrap-reminder.ts) for a markdown file. The reminder fires when a Write/Edit INTRODUCES prose broken mid-sentence at a fixed column — fine in a repo .md, where GFM soft breaks collapse to a space, but rendered as literal <br> once that prose reaches release notes, issue/PR bodies or comments, and noisy in every diff because rewording one sentence re-flows the whole paragraph. Add a comment containing MD-HARD-WRAP-OK (any comment style, e.g. `<!-- MD-HARD-WRAP-OK -->`) when the wrapping is deliberate — a verbatim quoted email, a fixed-width sample, or prose whose line breaks are themselves the content. Pre-existing wraps never fire (net-new only), so this marker is only needed for wrapping you are adding on purpose. The same file-level comment is honoured by the two sibling surfaces that share lib/markdown-net-new-hard-wraps.ts: posttooluse-bash-markdown-hard-wrap-reminder.ts (Markdown written by a Bash command) and pretooluse-markdown-commit-hard-wrap-guard.ts (DENIES a git commit that adds wraps; the marker anywhere in the commit command also passes the whole commit).",
    },
    {
      markerNameTokenIncludingSuffix: "BROAD-PROCESS-SIGNAL-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-broad-process-signal-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the broad process-signal guard (pretooluse-broad-process-signal-guard.ts, kill guard v2), which DENIES a kill/pkill/killall that is broad by construction: `kill -1` or `kill 0` as a target, a shared runtime or host program by name (`pkill node`, `killall bun`, `kill $(pgrep claude)`), a user-wide `-u` with no process name, or a pkill pattern with under five literal characters. It checks Bash commands and the text of shell scripts written with Write/Edit. Measured 2026-09-27: one pattern-aimed pkill SIGTERMed eight Claude Code sessions and every Electron app's crash reporter on the operator's Mac. A JUSTIFICATION IS MANDATORY: write `BROAD-PROCESS-SIGNAL-OK: <reason>` with at least 10 characters. You should almost never need it: signal the PID you started (`cmd & pid=$!; kill \"$pid\"`), or list with `pgrep -fl '<specific command line>'` and kill by PID. `kill -1 <pid>` (SIGHUP), `kill -0 <pid>` probes, `pgrep` alone and mere mentions are never flagged, so if you are reaching for this marker to unblock one of those, the guard has a bug and the right fix is a test. Spoke: plugins/itp-hooks/docs/broad-process-signal-guard.md.",
    },
    {
      markerNameTokenIncludingSuffix: "PLAIN-TIMEOUT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-plain-timeout-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the plain-timeout guard (pretooluse-plain-timeout-guard.ts), which DENIES a Bash command that runs `timeout` or `gtimeout` without `--foreground`: a plain timeout puts its child in a new process group, so an interrupt no longer reaches the child. Write `# PLAIN-TIMEOUT-OK: <reason of 10+ characters>` anywhere in the command; the use is logged. Prefer `timeout --foreground <duration> <command>`, or background the command and kill it by PID.",
    },
    {
      markerNameTokenIncludingSuffix: "IMSG-RAW-SEND-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-imessage-raw-send-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the iMessage raw-send guard (pretooluse-imessage-raw-send-guard.ts), which DENIES a Bash command that sends an iMessage or SMS around tlg's imsg-say: `imsg send` and its other outgoing subcommands (edit, react, tapback, typing, unsend included), `imessage-reply` without --dry-run, `osascript` telling Messages to send, `shortcuts run` of a messaging shortcut, or interpreter code running one of those, also behind uv run, npx, find -exec, eval, a pipe into a shell, $(which imsg) or an alias. Every agent-sent iMessage carries the provenance footer with its im: reference, a ledger line and a chat.db confirmation, and only imsg-say does all three (owner, 2026-12-13). Write `# IMSG-RAW-SEND-OK: <reason of 10+ characters>` anywhere in the command; the use and the reason are logged. Prefer `bun \"$(cc-plugin-root tlg)/scripts/imsg-say.ts\" send|reply ...`.",
    },
    {
      markerNameTokenIncludingSuffix: "LARK-RAW-SEND-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-lark-raw-send-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the Lark raw-send guard (pretooluse-lark-raw-send-guard.ts), which DENIES a Bash command that posts a Lark message as the owner around tlg's lark-say: `lark-cli im +messages-send` or `+messages-reply` as the user or with no --as, `lark-cli api POST /open-apis/im/v1/messages...` the same way, the owner's local lark-send.mjs, lark-msg.mjs send|reply|quote|thread and mcp-call.mjs call im.v1.message.create|reply, or interpreter code running one of those, also behind runners, a pipe into a shell, $(which lark-cli) or an alias. Every agent-sent Lark message posted as the owner carries the italic provenance footer with its lk: reference, a ledger line and a read-back confirmation, and only lark-say does all three (owner, 2026-12-13). `--as bot` and `--dry-run` pass without it. Write `# LARK-RAW-SEND-OK: <reason of 10+ characters>` anywhere in the command; the use and the reason are logged. Prefer `bun \"$(cc-plugin-root tlg)/scripts/lark-say.ts\" send|reply ...`.",
    },
    {
      markerNameTokenIncludingSuffix: "LONG-JOB-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-long-job-pueue-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the long-job guard (pretooluse-long-job-pueue-guard.ts), active only on a host that opts in (ITP_HOOKS_REQUIRE_PUEUE=1 or an itp-hooks/require-pueue config file), which DENIES a training or backfill script, a whole-suite pytest, `cargo build --release` or a long download started outside pueue. Write `# LONG-JOB-OK: <reason of 10+ characters>` anywhere in the command; the use is logged. Prefer `pueue add -- memjob <command>`.",
    },
    {
      markerNameTokenIncludingSuffix: "UV-PYTHON-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-uv-python-pin-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the uv Python pin guard (pretooluse-uv-python-pin-guard.ts), which DENIES a Bash command that sets UV_PYTHON (export, prefix or env) or runs `uv run|sync --python` / `-p` inside a repository that pins its own Python (.python-version, uv.lock, .venv or requires-python). Write `# UV-PYTHON-OK: <reason of 10+ characters>` anywhere in the command; the use is logged. Prefer plain `uv run`; see the python-toolchain skill.",
    },
    {
      markerNameTokenIncludingSuffix: "HAIKU-MONITOR-SKIP",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-long-runtime-haiku-monitor-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the long-runtime Haiku monitor reminder (pretooluse-long-runtime-haiku-monitor-reminder.ts), a SOFT reminder that never denies. It fires on a Bash call that may run past 5 minutes (run_in_background, a timeout above 300000 ms, or a `pueue add` invocation) and asks for a background health-check monitor started with the Agent tool and the bare alias `model: \"haiku\"`. Use the marker when the run is known to be short or something else already watches it. Spoke: plugins/itp-hooks/docs/long-runtime-haiku-monitor-reminder.md.",
    },
    {
      markerNameTokenIncludingSuffix: "OLD-GIT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-old-git-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the old-git guard (pretooluse-old-git-guard.ts), which DENIES a hook-firing git command (commit, push, merge, pull, rebase, cherry-pick, revert, am) when the git that would run is older than 2.54, including an explicit /usr/bin/git on macOS. Config-based hooks (hook.<name>.event in ~/.gitconfig) need git >= 2.54, and an older git silently runs none of them. A JUSTIFICATION IS MANDATORY: write `OLD-GIT-OK: <reason>` with at least 10 characters. The right fix is almost always /opt/homebrew/bin/git or Homebrew first on PATH; use the marker only where no config-based hook gate applies. Spoke: plugins/itp-hooks/docs/old-git-guard.md.",
    },
    {
      markerNameTokenIncludingSuffix: "ORCA-NO-AGENT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-orca-worktree-agent-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the Orca worktree agent guard (pretooluse-orca-worktree-agent-guard.ts), which DENIES `orca worktree create` without `--agent` (operator, 2026-11-01: a worktree gets an Orca sidebar entry only when it gets a session). Use it only when something else fills the worktree's terminal right away, and say what.",
    },
    {
      markerNameTokenIncludingSuffix: "PKILL-OPTION-ORDER-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pkill-option-after-pattern-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the pkill/pgrep option-order guard (pretooluse-pkill-option-after-pattern-guard.ts), which DENIES a Bash command in which `pkill` or `pgrep` carries an option-looking argument AFTER its first pattern, e.g. `pkill -f 'bun server.ts' -n`. macOS/BSD getopt stops at the first non-option argument, so that trailing `-n` is a second PATTERN and pkill signals every process whose command line contains it; on 2026-09-27 exactly that line SIGTERMed eight Claude Code sessions and every Electron app's crash reporter on the operator's Mac. A JUSTIFICATION IS MANDATORY: write `PKILL-OPTION-ORDER-OK: <reason>` with at least 10 characters. You should almost never need it: the corrected order (every option before the first pattern) is equivalent on Linux and right on macOS, and a pattern that genuinely begins with '-' is written after `--` (`pkill -f -- '-n'`), which the guard already allows. Mentions of such a command (quoted text, comments, heredocs fed to cat/python/git) are not flagged either, so if you are reaching for this marker to unblock one of those, the guard has a bug and the right fix is a test. Spoke: plugins/itp-hooks/docs/pkill-option-after-pattern-guard.md.",
    },
    {
      markerNameTokenIncludingSuffix: "PROCESS-STORM-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/process-storm-patterns.mjs",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a bash command or a file that the process-storm-guard would otherwise block: a program that copies itself, a loop that starts programs without waiting, gh inside a git credential helper, or full mise/proto activation in .zshenv. Counts only as a comment with its reason on the same line, not inside a quoted text. Since 2026-12-30 nothing else is judged, so of the markers in this repository only the one in the guard's own test file still has an effect.",
    },
    {
      markerNameTokenIncludingSuffix: "PUEUE-LOCAL-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pueue-local-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a `pueue` command that targets a remote daemon (the guard normally enforces local-only targeting to prevent accidentally queueing work on the wrong host). NOTE: pueue-local-guard is NOT YET migrated to the iter-107 helper (iter-112+ candidate); this registry entry is forward-looking and the audit treats this marker as known even before the migration lands.",
    },
    {
      markerNameTokenIncludingSuffix: "RELEASE-NOTES-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-release-notes-extensiveness-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a release/tag command that the release-notes-extensiveness-guard would otherwise block for thin notes. The guard hard-blocks `gh release create|edit`, annotated semver `git tag`, and semantic-release / `moon run repo:release-*` unless the notes carry BOTH a narrative paragraph and a ≥4-item point-form list (for semantic-release it inspects releasable commit bodies since the last tag). Add `RELEASE-NOTES-OK: <≥10-char reason>` to the command for a genuinely un-narratable release — a pure dependency bump, a chore-only release, or a re-tag. On a semantic-release command use RELEASE_NOTES_OK=\"<reason>\" as an environment assignment instead: the release task reads it too, while this comment passes the hook only. Reason-gated (≥10 chars) so the bypass is deliberate. Doctrine SSoT: ~/.claude/skills/release-notes/references/doctrine.md.",
    },
    {
      markerNameTokenIncludingSuffix: "SETPROCTITLE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        'Suppress the setproctitle-reminder PostToolUse hint, which fires when a Python service or daemon file is edited but does not import `setproctitle`. Used when the file is genuinely NOT a long-running service (e.g., a short-lived CLI invocation or a one-shot script that happens to share filename patterns with daemon code). Iter-112 migration: pre-iter-112 detection used `fileContent.includes("# SETPROCTITLE-OK")` (required leading `# ` comment prefix); iter-112 routes through the canonical helper in CASE_SENSITIVE / FILE_WIDE mode (pure substring match on `SETPROCTITLE-OK`), which also accepts `// `, `<!-- `, or no comment prefix — matching the UPPER-KEBAB-CASE-never-collides substring convention used by the other 11 registry entries.',
    },
    {
      markerNameTokenIncludingSuffix: "SHELL-SAFETY-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-shell-script-safety-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 8,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a shell script (Write/Edit on .sh/.bash/.zsh or shebang-declared files) that introduces mechanically-decidable defects detected by the shell-script-safety-guard: (1) RULE 1 — STATUS-LOSS-AFTER-IF: $? after fi with no else/elif branch masks real failure (2026-08-02 css incident, empirical fact A); (2) RULE 2 — MASKED-COMMAND-SUBSTITUTION: local|export|readonly|declare|typeset VAR=$(cmd) silently defeats set -e errexit (empirical fact D). REQUIRES a ≥8-character reason after the colon (enforces intentionality — shorthand like 'legacy' is too terse, 'legacy error-handling' or 'temporary workaround' acceptable). Used sparingly when the script's purpose genuinely requires the risky pattern — split assignments and else branches are strongly preferred. Reason-gated doctrine SSoT: ~/.claude/CLAUDE.md § 'Empirically verified bash semantics (probed 2026-08-02)'.",
    },
    {
      markerNameTokenIncludingSuffix: "SSoT-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-ssot-principles.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the once-per-session SSoT reminder (posttooluse-ssot-principles.ts), which speaks when ast-grep finds a hardcoded default or a direct environment read in .py, .ts, .mts, .cts, .rs or .go. In a `#` or `//` comment anywhere in the new text it skips the check for that edit; on a flagged line it drops only that finding. The mixed-case spelling is grandfathered. Until 2026-12-30 the marker also silenced a guard against version numbers in Markdown; that guard is retired, so the marker has no effect in a document any more.",
    },
    {
      markerNameTokenIncludingSuffix: "ALLOW-LEGACY-TS",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-typescript-version-guard.ts; plugins/itp-hooks/hooks/pretooluse-typescript-legacy-install-command-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a Write/Edit on package.json that declares a pre-7 TypeScript version (pretooluse-typescript-version-guard) OR a Bash install command that would install a pre-7 TypeScript (pretooluse-typescript-legacy-install-command-guard). The guard enforces the TypeScript 7 ONLY doctrine. Escape via file-wide marker (package.json or command). SSoT: ~/.claude/skills/typescript-7/references/doctrine.md",
    },
    {
      markerNameTokenIncludingSuffix: "GH-HARD-WRAP-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-github-hard-wrap-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a `gh release create|edit`, `gh issue create|edit|comment`, `gh pr create|edit|comment`, or `gh api` write-to-releases/issues/pulls command whose prose text contains hard-wraps at a fixed column width. GitHub Flavored Markdown renders every newline as `<br>`, so prose wrapped at ~100 columns becomes columns of short mid-sentence lines instead of reflowing to the reader's window. The guard detects hard-wraps in --notes, --notes-file, --body, --body-file, and in a `gh api` body=/notes= field or --input envelope's .body. It deliberately does NOT inspect git objects: hard wrapping at 72 columns is the correct convention for a commit or annotated-tag message, and the reflow belongs at the publish boundary. Add GH-HARD-WRAP-OK to the command when the hard-wrapping is intentional (e.g., an intentional code sample or ASCII table in a release note).",
    },
    {
      markerNameTokenIncludingSuffix: "ASK-OPTION-NEWLINE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-askuserquestion-line-terminator-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow an AskUserQuestion call whose option `description` or `label` contains a line terminator (LF, CR, U+2028, U+2029). Claude Code replaces every one of them with U+FFFD before rendering the option, so a two-paragraph description reaches the user as '...forever.<FFFD><FFFD>II. SHORT-TERM WIN:' — upstream regression anthropics/claude-code#88836, introduced in 2.1.235 and re-measured still present in 2.1.260. The guard denies rather than repairs, because tool-schemas.ts registers no AskUserQuestion schema and an unregistered tool cannot receive updatedInput. Unlike every other marker in this registry the content scanned is not a FILE but the SERIALIZED tool input, since AskUserQuestion has no command string — put ASK-OPTION-NEWLINE-OK anywhere in the call (the `question` text is the natural place) when a literal break is wanted despite the mangling. The normal fix is not this marker: join the parts with ' \\u2014 ' (space, em dash, space), or move genuinely multi-line material into `question` or `preview`, which render newlines correctly and are deliberately not inspected. Delete this entry together with the guard once the upstream replacer is gone.",
    },
    {
      markerNameTokenIncludingSuffix: "GMAIL-BODY-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-gmail-body-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a `gmail draft` / `draft-update` command whose body text contains hard-wraps at a fixed column width or raw markdown constructs. The gmail CLI turns every newline into an HTML `<br>` and HTML-escapes the body (does not render markdown), so prose wrapped at ~100 columns becomes columns of short mid-sentence lines, and `**bold**`, `` `code` ``, `[text](url)`, `#` headings, and `|tables|` render literally. The guard detects hard-wraps and literal markdown in --body and --body-file arguments. Add GMAIL-BODY-OK to the command when the wrapped/markdown format is intentional (e.g., an intentional ASCII table body).",
    },
    {
      markerNameTokenIncludingSuffix: "HTML-MEASURE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-html-measure-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Suppress the HTML measure guard (pretooluse-html-measure-guard.ts), which DENIES writing an HTML page, stylesheet or page builder that introduces a fixed text width (max-width in em/ch/rem, width in ch, a px max-width on a page container, white-space: pre* on prose), and DENIES `orca artifacts share|update` or `wrangler pages deploy` of such a page. Text on an HTML page follows the browser window (operator, 2026-10-28). Put HTML-MEASURE-OK in a comment in the file (or anywhere in the command) only for a page that must stay as it is, such as an outside page archived verbatim. For your own page, delete the declaration instead. Spoke: plugins/itp-hooks/docs/html-measure-guard.md.",
    },
    {
      markerNameTokenIncludingSuffix: "GMAIL-SEND-OK",
      consumerHookSourceFileRelativePath:
        "plugins/gmail-commander/hooks/gmail-send-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a direct call to the Gmail send endpoints (REST `messages/send` / `drafts/send`, or client-library `messages.send` / `drafts.send`) in a Bash command, in a script that command executes, or in a code file written with Write/Edit, and allow a Bash command that reads the cached OAuth tokens in `~/.claude/tools/gmail-tokens/`. The guard exists because a raw send without a From line goes out under the account's DEFAULT send-as identity (incident 2026-10-08). Place `GMAIL-SEND-OK: <reason of 10+ characters>` in the command, the written content, or the executed script. There is no escape for the Read and Grep tools on the token directory.",
    },
    {
      markerNameTokenIncludingSuffix: "CLAUDE-MD-SIZE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-claude-md-size-budget-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the CLAUDE.md size-budget reminder (posttooluse-claude-md-size-budget-reminder.ts), which suggests a hub-and-spoke split when a CLAUDE.md reaches 36,000 characters (90% of the 40,000 budget). Put CLAUDE-MD-SIZE-OK anywhere in the file (e.g. `<!-- CLAUDE-MD-SIZE-OK -->`) when the file is intentionally flat, such as a generated or append-only log. Detection is a plain substring check, not the iter-107 helper.",
    },
    {
      markerNameTokenIncludingSuffix: "DUCKDB-SKIP",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-parquet-duckdb-nudge.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the Parquet-to-DuckDB nudge (pretooluse-parquet-duckdb-nudge.ts) for one Bash command. Append `# DUCKDB-SKIP` to the command; the `#` is required (regex `#\\s*DUCKDB-SKIP`, case-insensitive, not the iter-107 helper).",
    },
    {
      markerNameTokenIncludingSuffix: "FAIL-FAST-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the fail-fast loop reminder in posttooluse-reminder.ts, which flags a TypeScript/JavaScript batch loop that swallows per-item failures. Put FAIL-FAST-OK anywhere in the written file when the loop intentionally tolerates per-item failures. Plain substring check, not the iter-107 helper.",
    },
    {
      markerNameTokenIncludingSuffix: "HEADLESS-P-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-headless-claude-p-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a headless `claude -p` invocation that the headless-claude-p guard (pretooluse-headless-claude-p-guard.ts) would deny because it provably cannot do what it asks for: `--output-format stream-json` without `--verbose`, the non-existent `CLAUDE_EFFORT` variable, or an `--effort` value that is not a real level. Add HEADLESS-P-OK anywhere in the command.",
    },
    {
      markerNameTokenIncludingSuffix: "PII-GATE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pii-push-gate.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a `git push` that the PII push gate (pretooluse-pii-push-gate.ts) would block because its ADDED lines carry secrets or, when the repository is not known to be private, personal data. Add `PII-GATE-OK: <why publishing this is correct>` (10+ characters) to the command.",
    },
    {
      markerNameTokenIncludingSuffix: "PR-CITATION-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pr-citation-evidence-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a `gh pr comment` / `gh pr review` (or the matching `gh api` write to a PR's comments or reviews) that the PR citation-evidence guard (pretooluse-pr-citation-evidence-guard.ts) would deny because its body calls a solution best practice, state of the art, recommended or per the spec without URLs and verbatim quotes from authoritative sources. Add PR-CITATION-OK anywhere in the command.",
    },
    {
      markerNameTokenIncludingSuffix: "PTH-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pth-contamination-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a Bash command that the `.pth` contamination guard (pretooluse-pth-contamination-guard.ts) would block or question: `maturin develop` on a remote host, `rsync` into site-packages, or a non-wheel `pip install` on a remote host, all of which can leave a `.pth` file that silently loads stale source. Append `# PTH-OK` (dev-only); the `#` is required (regex `# PTH-OK`, case-insensitive, not the iter-107 helper).",
    },
    {
      markerNameTokenIncludingSuffix: "PUEUE-SKIP",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pueue-wrap-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Prevent the pueue auto-wrap (pretooluse-pueue-wrap-guard.ts) from routing a long-running Bash command through pueue. Append `# PUEUE-SKIP` to the command (regex `# *PUEUE-SKIP`, case-insensitive, not the iter-107 helper). PUEUE-WRAP wins when both are present.",
    },
    {
      markerNameTokenIncludingSuffix: "PUEUE-WRAP",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-pueue-wrap-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Force the pueue auto-wrap (pretooluse-pueue-wrap-guard.ts) to route a Bash command through pueue even when its heuristics would not. Append `# PUEUE-WRAP` to the command (regex `# *PUEUE-WRAP`, case-insensitive, not the iter-107 helper); it is checked before PUEUE-SKIP.",
    },
    {
      markerNameTokenIncludingSuffix: "PUSHOVER-BUDGET-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-pushover-budget-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the Pushover budget reminder (posttooluse-pushover-budget-reminder.ts), a soft nudge that fires when written code or an inline Bash send constructs a Pushover message, reminding Claude of the size limits and of the title, url and attachment channels. Nothing is blocked; add PUSHOVER-BUDGET-OK anywhere in the file to silence it.",
    },
    {
      markerNameTokenIncludingSuffix: "SIGPIPE-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/posttooluse-sigpipe-pipefail-reminder.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "SAME_LINE_ONLY",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Silence the SIGPIPE-under-pipefail reminder (posttooluse-sigpipe-pipefail-reminder.ts, detector in lib/sigpipe-under-pipefail-detector-iter125.ts) for one pipeline whose producer may die of SIGPIPE when an early-exiting reader (`head`, `grep -q`, ...) closes the pipe under `set -o pipefail`. Put `SIGPIPE-OK: <reason>` on the pipeline's own logical line (any continuation line of it counts). A file-wide SHELL-SAFETY-OK also silences it. Plain substring check, not the iter-107 helper.",
    },
    {
      markerNameTokenIncludingSuffix: "TCC-ORDERING-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-tcc-grant-ordering-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_SENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 10,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a Bash command that the TCC grant-ordering guard (pretooluse-tcc-grant-ordering-guard.ts) would block: deleting a macOS application bundle before resetting its TCC privacy grants (which strands the grants), or a launchd target given as a filename. Add `TCC-ORDERING-OK: <why this ordering is safe here>` (10+ characters) to the command.",
    },
    {
      markerNameTokenIncludingSuffix: "UV-OK",
      consumerHookSourceFileRelativePath:
        "plugins/itp-hooks/hooks/pretooluse-uv-enforcement-guard.ts",
      caseSensitivityModeDeclaredAtConsumerCallSite: "CASE_INSENSITIVE",
      windowSemanticsModeDeclaredAtConsumerCallSite: "FILE_WIDE",
      minimumReasonCharacterCountRequiredAfterColonOrZeroForOptional: 0,
      humanReadableEscapeHatchDescriptionForOperatorDocumentation:
        "Allow a Bash command that the UV enforcement guard (pretooluse-uv-enforcement-guard.ts) would block for using pip, conda, pipx, virtualenv or easy_install instead of the uv equivalent. Append `# UV-OK`; the `#` is required (regex `# UV-OK`, case-insensitive, not the iter-107 helper).",
    },
  ] as const;

/**
 * Convenience accessor: O(N) lookup by marker name. N stays small enough that
 * a Map isn't worth its construction cost on a per-hook-invocation path.
 */
export function lookupCanonicalRegistryEntryByMarkerNameTokenOrUndefinedWhenAbsent(
  markerNameTokenIncludingSuffix: string,
): MarketplaceWideEscapeHatchProducerMarkerCanonicalRegistryEntry | undefined {
  return MARKETPLACE_WIDE_ESCAPE_HATCH_PRODUCER_MARKER_CANONICAL_REGISTRY.find(
    (entry) =>
      entry.markerNameTokenIncludingSuffix === markerNameTokenIncludingSuffix,
  );
}

/**
 * Convenience accessor: returns a sorted list of every known marker token
 * (for audit output, documentation generation, etc.).
 */
export function listAllCanonicalRegistryMarkerNameTokensSortedAlphabetically(): ReadonlyArray<string> {
  return MARKETPLACE_WIDE_ESCAPE_HATCH_PRODUCER_MARKER_CANONICAL_REGISTRY.map(
    (entry) => entry.markerNameTokenIncludingSuffix,
  ).toSorted();
}
