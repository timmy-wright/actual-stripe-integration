.PHONY: regenerate-config validate-config

regenerate-config:
	node --env-file=.env dist/cli.js prepare-config --output config.yaml

validate-config:
	node --env-file=.env dist/cli.js validate-actual --config config.yaml
