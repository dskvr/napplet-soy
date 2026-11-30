# Pre-npm `@soytec/*` Verification Tarballs

These packed tarballs are temporary pre-npm verification pins so that stateless
`soytec/napplet-soy` can install, typecheck, build, and run all tests in
complete isolation (zero relative sibling checkouts and zero `@soytec/creator`
dependency) before `@soytec/*` packages are published to npmjs.org:

- `soytec-protocol-0.35.0.tgz` (`@soytec/protocol@0.35.0`, built from `soytec/soyli` `feat/reconcile-and-packages` @ `e719122`)
- `soytec-runtime-0.35.0.tgz` (`@soytec/runtime@0.35.0`, built from `soytec/soyli` `feat/reconcile-and-packages` @ `e719122`)
- `soytec-service-contracts-0.1.0.tgz` (`@soytec/service-contracts@0.1.0`, packed from `soytec/napplet-services` `feat/initial-services-extraction` @ `9330429`)

Once `@soytec/protocol`, `@soytec/runtime`, and `@soytec/service-contracts` are
published to npmjs.org (after `soytec/soyli#5` and `soytec/napplet-services#1`
merge and publish):

1. Replace the `file:./vendor/soytec-packages/...` specifiers and `overrides` in
   root `package.json` with exact npm registry versions (`"0.35.0"` / `"0.1.0"`
   or newer).
2. Run `bun install` to refresh `bun.lock`.
3. Remove `vendor/soytec-packages/`.
