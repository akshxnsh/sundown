.PHONY: test plug-test docker-plug-test report-demo

test:
	npm test

plug-test:
	node scripts/plug-test.mjs

docker-plug-test:
	docker build -t sundown-judge . && docker run --rm sundown-judge

report-demo:
	node scripts/make-demo-log.mjs fixtures/demo-night.jsonl
	node src/cli/editor.ts --log fixtures/demo-night.jsonl --out report
