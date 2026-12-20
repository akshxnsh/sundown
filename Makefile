.PHONY: test plug-test docker-plug-test

test:
	npm test

plug-test:
	node scripts/plug-test.mjs

docker-plug-test:
	docker build -t sundown-judge . && docker run --rm sundown-judge
