CURRENCY ?= NZD

.PHONY: regenerate-config validate-config validate-coding validate-payouts fix-payouts

regenerate-config:
	node --env-file=.env dist/cli.js prepare-config --output config.yaml

validate-config:
	node --env-file=.env dist/cli.js validate-actual --config config.yaml

validate-payouts:
	# make validate-payouts FROM=2026-01-01 TO=2026-02-01
	node --env-file=.env dist/cli.js validate-payouts --config config.yaml --currency "$(CURRENCY)" --from "$(FROM)" --to "$(TO)" --human-output

fix-payouts:
	# make validate-payouts FROM=2026-01-01 TO=2026-02-01
	node --env-file=.env dist/cli.js validate-payouts --config config.yaml --currency "$(CURRENCY)" --from "$(FROM)" --to "$(TO)" --human-output --fix
