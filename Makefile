STELLAR ?= stellar
CARGO_TARGET_DIR ?= target
WASM_DIR := $(CARGO_TARGET_DIR)/wasm32v1-none/release
REF ?=
NETWORK ?= testnet

export CARGO_TARGET_DIR
export NETWORK

.PHONY: all fmt test build verify demo demo-complete health clean-clone

all: fmt test build verify

fmt:
	cargo fmt --all -- --check

test:
	cargo test -p gates -- --test-threads=4
	cargo test --workspace --exclude gates

build:
	$(STELLAR) contract build --locked

verify:
	cd blend-wasm && sha256sum -c SHA256SUMS
	$(STELLAR) contract build --locked --package covered-escrow
	$(STELLAR) contract build --locked --package title-escrow
	$(STELLAR) contract build --locked --package pool-governor
	$(STELLAR) contract build --locked --package dealer-holder
	cmp $(WASM_DIR)/covered_escrow.wasm gates/testdata/covered_escrow.wasm
	cmp $(WASM_DIR)/title_escrow.wasm contracts/title-desk/testdata/title_escrow.wasm
	cmp $(WASM_DIR)/dealer_holder.wasm contracts/dealer-exit/testdata/dealer_holder.wasm
	@if [ -f contracts/pool-governor/testdata/pool_governor.wasm ]; then \
		cmp $(WASM_DIR)/pool_governor.wasm contracts/pool-governor/testdata/pool_governor.wasm; \
	fi

demo:
	bash scripts/demo.sh

demo-complete:
	bash scripts/demo-complete.sh

health:
	bash scripts/testnet/health.sh

clean-clone:
	bash scripts/clean-clone-check.sh $(REF)
