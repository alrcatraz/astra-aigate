# astra-aigate — execution layer (convention: development-skills → declarative-systems
# → guix-packaging § "Self-built projects": Guix declares the environment
# (.guix/channels.scm + .guix/manifest.scm via `guix shell -m .guix/manifest.scm`),
# Make only orchestrates incremental execution. npm scripts in package.json remain
# the single source of truth for the underlying commands; these targets are stable
# entry points for humans and CI (CI runs the same commands inside executor-guixsd).

SHELL := /bin/bash
.DEFAULT_GOAL := help

.PHONY: help
help: ## list available targets
	@grep -hE "^[a-zA-Z_-]+:.*?## " $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

.PHONY: test
test: ## full unit suite (node --test, same invocation CI runs)
	npm run test

.PHONY: lint
lint: ## eslint with the repo's suppressions file
	npm run lint

.PHONY: build
build: ## isolated next build (backend + dashboard)
	npm run build

.PHONY: build-release
build-release: ## full release build incl. build-sha stamping
	npm run build:release

.PHONY: dev
dev: ## dev server
	npm run dev

.PHONY: clean
clean: ## remove build artefacts
	rm -rf .build dist .eslintcache .next

.PHONY: typecheck-core
typecheck-core: ## core TypeScript typecheck
	npm run typecheck:core

.PHONY: check-compression
check-compression: ## compression budget gate
	npm run check:compression-budget

.PHONY: test-compression
test-compression: ## compression unit suite (targeted)
	node --max-old-space-size=8192 --import tsx/esm --import ./open-sse/utils/setupPolyfill.ts --import ./tests/_setup/isolateDataDir.ts --test --test-concurrency=8 "tests/unit/compression/*.test.ts"
