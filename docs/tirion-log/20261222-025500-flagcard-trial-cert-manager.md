# Tirion call: setup command on cert-manager (node src/cli/learn.ts)

Run on a separate full-history clone of cert-manager. Not saved (no terminal to approve).

## Prompt
Read this repository and find how it registers feature flags. Do not edit, create or delete any file.
Reply with ONLY a JSON object, no other text:
{"globs":[],"entryPattern":"","stageOk":[],"forceOnHint":""}

- globs: repo-relative paths or globs (only *, ** and ?) of the files that register feature flags. Not test files.
- entryPattern: a JavaScript regular expression source (no slashes; at most 500 characters; one line). It is applied with flags "gm"
  to the text of those files with comments blanked. Each match is one registration of a flag that is ON by default.
  It must have a named group (?<name>...) capturing the flag name, and, if the repo has maturity stages, a named group
  (?<stage>...) capturing the stage label.
- stageOk: the stage labels, exactly as (?<stage>) captures them, that mean the feature is finished. [] without stages.
- forceOnHint: one sentence telling a test writer how to force a flag on in a test; write {flag} where the flag name goes.

## Output of the command (card from Tirion, flags found by code)
```
Card:
{
  "globs": [
    "internal/*/feature/features.go"
  ],
  "entryPattern": "^[ \\t]*(?<name>[A-Za-z_]\\w*)[ \\t]*:[ \\t]*\\{[ \\t]*Default:[ \\t]*true[ \\t]*,[ \\t]*PreRelease:[ \\t]*featuregate\\.(?<stage>\\w+)[ \\t]*\\}",
  "stageOk": [
    "GA"
  ],
  "forceOnHint": "In a Go test, call featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultMutableFeatureGate, feature.{flag}, true), importing k8s.io/component-base/featuregate/testing as featuregatetesting, github.com/cert-manager/cert-manager/pkg/util/feature as utilfeature, and the component's internal/<controller|webhook|cainjector>/feature package as feature."
}

Flags found:
  CAInjectorMerging  internal/cainjector/feature/features.go:75  stage=GA  scan
  DisallowInsecureCSRUsageDefinition  internal/controller/feature/features.go:230  stage=GA  scan
  StableCertificateRequestName  internal/controller/feature/features.go:231  stage=Beta  skip
  SecretsFilteredCaching  internal/controller/feature/features.go:232  stage=Beta  skip
  ExperimentalGatewayAPISupport  internal/controller/feature/features.go:235  stage=Beta  skip
  AdditionalCertificateOutputFormats  internal/controller/feature/features.go:237  stage=GA  scan
  LiteralCertificateSubject  internal/controller/feature/features.go:239  stage=Beta  skip
  NameConstraints  internal/controller/feature/features.go:241  stage=Beta  skip
  OtherNames  internal/controller/feature/features.go:242  stage=Beta  skip
  UseDomainQualifiedFinalizer  internal/controller/feature/features.go:243  stage=GA  scan
  DefaultPrivateKeyRotationPolicyAlways  internal/controller/feature/features.go:244  stage=GA  scan
  ACMEHTTP01IngressPathTypeExact  internal/controller/feature/features.go:245  stage=Beta  skip

12 found, 5 will be scanned, 7 skipped
not saved: run this in a terminal to approve
```
