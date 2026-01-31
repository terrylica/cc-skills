# research-repo Worktree Plugin

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Skills](https://img.shields.io/badge/Skills-1-blue.svg)]()
[![Claude Code](https://img.shields.io/badge/Claude%20Code-Plugin-purple.svg)]()

Git worktree management for research-repo with ADR-style naming and dynamic iTerm2 tab detection.

## Installation

```bash
claude plugin marketplace add terrylica/cc-skills
claude plugin install research-repo-worktree@cc-skills
```

## Features

- Natural language worktree creation ("create worktree for sharpe validation")
- Automatic slug derivation from descriptions (word economy rules)
- Three operational modes: new branch, remote tracking, existing branch
- Dynamic iTerm2 tab detection with acronym-based naming (AF-ssv)
- Stale worktree detection and cleanup prompts

## Operational Modes

| Mode             | Trigger Example                             | Action                                |
| ---------------- | ------------------------------------------- | ------------------------------------- |
| **New Branch**   | "create worktree for sharpe validation"     | Derive slug, create branch + worktree |
| **Remote Track** | "create worktree from origin/feat/existing" | Track remote branch in new worktree   |
| **Local Branch** | "create worktree for feat/2025-12-15-my-wt" | Use existing branch in new worktree   |

## Naming Conventions

### Worktree Folders

**Format**: `research-repo.worktree-YYYY-MM-DD-slug`

| Branch                                          | Worktree Folder                                                 |
| ----------------------------------------------- | --------------------------------------------------------------- |
| `feat/2025-12-14-sharpe-statistical-validation` | `research-repo.worktree-2025-12-14-sharpe-statistical-validation` |
| `feat/new-feature`                              | `research-repo.worktree-{TODAY}-new-feature`                      |

### iTerm2 Tab Names

**Format**: `AF-{acronym}` (first char of each word in slug)

| Slug                            | Tab Name |
| ------------------------------- | -------- |
| `sharpe-statistical-validation` | `AF-ssv` |
| `feature-genesis-skills`        | `AF-fgs` |

## Usage

### Create Worktree (Natural Language)

```
# New branch from description
"create worktree for sharpe statistical validation"
→ Claude derives slug: sharpe-statistical-validation
→ Prompts for branch type (feat/fix/refactor/chore)
→ Prompts for base branch (main/develop/other)
→ Creates: feat/2025-12-15-sharpe-statistical-validation

# Track remote branch
"create worktree from origin/feat/2025-12-10-existing-feature"

# Use existing local branch
"create worktree for feat/2025-12-15-my-feature"
```

### Detect Stale Worktrees

```bash
~/work/cc-skills/plugins/research-repo-worktree/skills/worktree-manager/scripts/detect-stale.sh
```

### Cleanup Worktree

```bash
# Remove worktree (keeps branch)
~/work/cc-skills/plugins/research-repo-worktree/skills/worktree-manager/scripts/cleanup-worktree.sh ~/work/research-repo.worktree-2025-12-14-slug

# Remove worktree and delete merged branch
~/work/cc-skills/plugins/research-repo-worktree/skills/worktree-manager/scripts/cleanup-worktree.sh ~/work/research-repo.worktree-2025-12-14-slug --delete-branch
```

## iTerm2 Integration

The plugin integrates with `~/scripts/iterm2/default-layout.py`:

1. On iTerm2 startup, `discover_alpha_forge_worktrees()` globs `~/work/research-repo.worktree-*`
2. Validates each against `git worktree list`
3. Generates `AF-{acronym}` tab names
4. Inserts tabs after the main AF tab

**Note**: Restart iTerm2 to see new worktree tabs.

## Files

```
research-repo-worktree/
├── plugin.json                           # Plugin metadata
├── README.md                             # This file
└── skills/
    └── worktree-manager/
        ├── SKILL.md                      # Skill definition (primary entry point)
        ├── references/
        │   └── naming-conventions.md     # Naming reference + slug derivation rules
        └── scripts/
            ├── create-worktree.sh        # Create worktree (3 modes)
            ├── detect-stale.sh           # Detect merged branches
            └── cleanup-worktree.sh       # Remove worktree
```

## Related

- [ADR: research-repo Git Worktree Management](/docs/adr/2025-12-14-research-repo-worktree-management.md)
- [Design Spec](/docs/design/2025-12-14-research-repo-worktree-management/spec.md)

## Troubleshooting

| Issue                      | Cause                         | Solution                                            |
| -------------------------- | ----------------------------- | --------------------------------------------------- |
| Branch already exists      | Local branch with same name   | Use existing branch mode or rename slug             |
| Remote branch not found    | Typo or not pushed yet        | Run `git fetch --all --prune` and check branch list |
| Worktree path exists       | Previous worktree not cleaned | Remove old worktree with cleanup script             |
| Main worktree not on main  | Previous work not committed   | Run `git checkout main` in main worktree first      |
| iTerm2 tab not appearing   | Dynamic layout not refreshed  | Restart iTerm2 to regenerate tabs                   |
| Slug derivation wrong      | Word economy rules unclear    | Check naming-conventions.md for examples            |
| Stale worktree not removed | Branch still has commits      | Use `--delete-branch` flag with cleanup script      |
| direnv not loading         | Shell hook not configured     | Add `eval "$(direnv hook zsh)"` to `~/.zshrc`       |

## License

MIT
