STELLAR ?= stellar
CARGO_TARGET_DIR ?= target
WASM_DIR := $(CARGO_TARGET_DIR)/wasm32v1-none/release
REF ?=
NETWORK ?=
MARKET ?=
RUN ?=
REQUEST_TX ?=
HOLDER ?=
COVER ?=
OFFLINE ?=
ONLINE ?=
JSON ?=
EXPECTED_REVISION ?=
RPC_URL ?=
HORIZON_URL ?=
OUT ?=
DRY_RUN ?=
RUNS_DIR ?=
QUOTE_RUN_DIR = $(or $(RUNS_DIR),deployments/runs$(if $(filter testnet,$(NETWORK)),-$(MARKET),))/$(NETWORK)-$(RUN)

export CARGO_TARGET_DIR
export NETWORK

.PHONY: all fmt test test-core test-standby build verify verify-release verify-demo export-evidence demo demo-request demo-complete demo-issuer repay-backstop repay-isolation plain-take-back verify-plain-take-back demo-quote verify-quote export-quote demo-keeper verify-keeper-loan test-demo health clean-clone check-docs

all: fmt test build verify

fmt:
	cargo fmt --all -- --check

test: test-core test-standby

# The two gate commands use the same filter, so each test is in exactly one.
test-core:
	cargo test -p gates -- --test-threads=4 --skip standby::
	cargo test -p sandbox-gates -- --test-threads=4
	cargo test --workspace --exclude gates --exclude sandbox-gates

test-standby:
	cargo test -p gates standby:: -- --test-threads=4

build:
	$(STELLAR) contract build --locked

verify-release:
	python3 scripts/verify-release.py --release deployments/release.json --wasm-dir $(WASM_DIR)

verify:
	cd blend-wasm && sha256sum -c SHA256SUMS
	$(STELLAR) contract build --locked --package covered-escrow
	$(STELLAR) contract build --locked --package title-escrow
	$(STELLAR) contract build --locked --package pool-governor
	$(STELLAR) contract build --locked --package dealer-holder
	$(STELLAR) contract build --locked --package cover
	$(STELLAR) contract build --locked --package note
	$(STELLAR) contract build --locked --package title-desk
	$(STELLAR) contract build --locked --package issuer-controller
	$(STELLAR) contract build --locked --package reserve-quote
	$(STELLAR) contract build --locked --package guarded-feed
	$(STELLAR) contract build --locked --package loan-escrow
	$(STELLAR) contract build --locked --package sandbox-desk
	$(STELLAR) contract build --locked --package sandbox-seat
	$(STELLAR) contract build --locked --package sandbox-oracle
	$(STELLAR) contract build --locked --package open-desk
	$(STELLAR) contract build --locked --package drill-desk
	$(STELLAR) contract build --locked --package drill-oracle
	$(STELLAR) contract build --locked --package standby-escrow
	$(STELLAR) contract build --locked --package standby-factory
	$(STELLAR) contract build --locked --package standby-desk
	$(STELLAR) contract build --locked --package earn-oracle
	$(STELLAR) contract build --locked --package earn-window
	$(STELLAR) contract build --locked --package working-escrow
	cmp $(WASM_DIR)/covered_escrow.wasm gates/testdata/covered_escrow.wasm
	cmp $(WASM_DIR)/title_escrow.wasm contracts/title-desk/testdata/title_escrow.wasm
	cmp $(WASM_DIR)/dealer_holder.wasm contracts/dealer-exit/testdata/dealer_holder.wasm
	cmp $(WASM_DIR)/guarded_feed.wasm gates/testdata/guarded_feed.wasm
	cmp $(WASM_DIR)/loan_escrow.wasm sandbox-gates/testdata/loan_escrow.wasm
	cmp $(WASM_DIR)/sandbox_desk.wasm sandbox-gates/testdata/sandbox_desk.wasm
	cmp $(WASM_DIR)/sandbox_seat.wasm sandbox-gates/testdata/sandbox_seat.wasm
	cmp $(WASM_DIR)/sandbox_oracle.wasm sandbox-gates/testdata/sandbox_oracle.wasm
	cmp $(WASM_DIR)/open_desk.wasm sandbox-gates/testdata/open_desk.wasm
	cmp $(WASM_DIR)/drill_desk.wasm sandbox-gates/testdata/drill_desk.wasm
	cmp $(WASM_DIR)/drill_oracle.wasm sandbox-gates/testdata/drill_oracle.wasm
	cmp $(WASM_DIR)/cover.wasm sandbox-gates/testdata/cover.wasm
	cmp $(WASM_DIR)/covered_escrow.wasm sandbox-gates/testdata/covered_escrow.wasm
	cmp $(WASM_DIR)/issuer_controller.wasm sandbox-gates/testdata/issuer_controller.wasm
	cmp $(WASM_DIR)/note.wasm sandbox-gates/testdata/note.wasm
	cmp $(WASM_DIR)/pool_governor.wasm sandbox-gates/testdata/pool_governor.wasm
	cmp $(WASM_DIR)/reserve_quote.wasm sandbox-gates/testdata/reserve_quote.wasm
	cmp $(WASM_DIR)/standby_escrow.wasm gates/testdata/standby_escrow.wasm
	cmp $(WASM_DIR)/standby_factory.wasm gates/testdata/standby_factory.wasm
	cmp $(WASM_DIR)/standby_desk.wasm gates/testdata/standby_desk.wasm
	cmp $(WASM_DIR)/standby_escrow.wasm scripts/standby/contracts/standby_escrow.wasm
	cmp $(WASM_DIR)/standby_factory.wasm scripts/standby/contracts/standby_factory.wasm
	cmp $(WASM_DIR)/standby_desk.wasm scripts/standby/contracts/standby_desk.wasm
	cmp $(WASM_DIR)/guarded_feed.wasm scripts/standby/contracts/guarded_feed.wasm
	cmp $(WASM_DIR)/issuer_controller.wasm scripts/standby/contracts/issuer_controller.wasm
	cmp $(WASM_DIR)/earn_oracle.wasm sandbox-gates/testdata/earn_oracle.wasm
	cmp $(WASM_DIR)/earn_window.wasm sandbox-gates/testdata/earn_window.wasm
	cmp $(WASM_DIR)/working_escrow.wasm gates/testdata/working_escrow.wasm
	python3 scripts/verify-release.py --release deployments/release.json --wasm-dir $(WASM_DIR)

require-network:
	@if [ -z "$(NETWORK)" ]; then echo "set NETWORK=local or NETWORK=testnet explicitly" >&2; exit 2; fi

demo: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) bash scripts/demo.sh

demo-request: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) RUN=$(RUN) REQUEST_TX=$(REQUEST_TX) HOLDER=$(HOLDER) \
		bash scripts/demo-request.sh

demo-complete: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) RUN=$(RUN) REQUEST_TX=$(REQUEST_TX) HOLDER=$(HOLDER) COVER=$(COVER) \
		bash scripts/demo-complete.sh

demo-issuer: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) bash scripts/demo-issuer.sh

repay-backstop: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) bash scripts/repay-backstop.sh

repay-isolation: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) RUN=$(RUN) bash scripts/repay-isolation.sh

plain-take-back: require-network
	NETWORK=$(NETWORK) bash scripts/plain-take-back.sh

verify-plain-take-back:
	cd keeper && npm run build --silent
	cd keeper && node dist/verify-plain-take-back.js $(if $(RUNS_DIR),--runs-dir $(abspath $(RUNS_DIR)),) \
		$(if $(RUN),--run $(RUN),) $(if $(COVERED),--covered $(abspath $(COVERED)),) \
		$(if $(RPC_URL),--rpc-url $(RPC_URL),) $(if $(HORIZON_URL),--horizon-url $(HORIZON_URL),) \
		$(if $(OFFLINE),--offline,) $(if $(JSON),--json,)

demo-quote: require-network
	NETWORK=$(NETWORK) MARKET=$(MARKET) bash scripts/demo-quote.sh

require-quote-run: require-network
	@if [ "$(NETWORK)" = testnet ] && [ "$(MARKET)" != fresh ]; then echo "set MARKET=fresh for a testnet paid-buyer run" >&2; exit 2; fi
	@if [ -z "$(RUN)" ]; then echo "set RUN=<paid-buyer run>" >&2; exit 2; fi

verify-quote: require-quote-run
	python3 scripts/verify_quote_loans.py $(QUOTE_RUN_DIR) $(if $(OFFLINE),--offline,)

export-quote: require-quote-run
	@python3 scripts/export_quote_loans.py $(QUOTE_RUN_DIR)

demo-keeper: require-network
	cd keeper && npm run build --silent
	NETWORK=$(NETWORK) MARKET=$(MARKET) bash scripts/demo-keeper.sh

verify-keeper-loan:
	cd keeper && npm run build --silent
	cd keeper && node dist/verify-keeper-loan.js $(if $(RUNS_DIR),--runs-dir $(RUNS_DIR),) \
		$(if $(NETWORK),--network $(NETWORK),) $(if $(MARKET),--market $(MARKET),) \
		$(if $(RUN),--run $(RUN),) $(if $(EXPECTED_REVISION),--expected-revision $(EXPECTED_REVISION),) \
		$(if $(RPC_URL),--rpc-url $(RPC_URL),) $(if $(HORIZON_URL),--horizon-url $(HORIZON_URL),) \
		$(if $(OFFLINE),--offline,) $(if $(JSON),--json,)

test-demo:
	@if [ "$(NETWORK)" != local ]; then echo "set NETWORK=local for test-demo" >&2; exit 2; fi
	NETWORK=local bash scripts/test-demo.sh

verify-demo:
	cd keeper && npm run build --silent
	cd keeper && node dist/verify-demo.js $(if $(NETWORK),--network $(NETWORK),) $(if $(MARKET),--market $(MARKET),) \
		$(if $(RUN),--run $(RUN),) $(if $(EXPECTED_REVISION),--expected-revision $(EXPECTED_REVISION),) \
		$(if $(RPC_URL),--rpc-url $(RPC_URL),) $(if $(HORIZON_URL),--horizon-url $(HORIZON_URL),) \
		$(if $(OFFLINE),--offline,) $(if $(JSON),--json,)

export-evidence:
	cd keeper && npm run build --silent
	cd keeper && node dist/export-evidence.js $(if $(NETWORK),--network $(NETWORK),) $(if $(MARKET),--market $(MARKET),) \
		$(if $(RUN),--run $(RUN),) $(if $(EXPECTED_REVISION),--expected-revision $(EXPECTED_REVISION),) \
		$(if $(DEMO),--demo $(DEMO),) $(if $(ISSUER),--issuer $(ISSUER),) $(if $(QUOTE),--quote $(QUOTE),) \
		$(if $(RPC_URL),--rpc-url $(RPC_URL),) $(if $(HORIZON_URL),--horizon-url $(HORIZON_URL),) \
		$(if $(OUT),--out $(abspath $(OUT)),) $(if $(DRY_RUN),--dry-run,)

health:
	MARKET=$(MARKET) bash scripts/testnet/health.sh

clean-clone:
	bash scripts/clean-clone-check.sh $(REF)

check-docs:
	node scripts/release/check-docs.mjs $(if $(ONLINE),--online,)
