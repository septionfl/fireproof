# Provenance of bundled HL7 files

Each file below, a specification or an example resource, is a copy of one file of the FHIR package named for it. No byte is changed. To check a copy, compare its SHA-256 (`Get-FileHash -Algorithm SHA256 <path>` in PowerShell, or `sha256sum <path>`) with the value here.

The files in `src/sample/specs/synthetic/` are written for this project and come from no package.

The four examples in `src/sample/examples/us-core/` are official US Core 6.1.0 examples. The import modal offers the coded Axid order and the Tylenol plan. The tests use all four. The patient in them, Amy Shaw, is fictional.

## `src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-3.1.1.json`

- Package: `hl7.fhir.us.core` 3.1.1
- Package URL: <https://packages.fhir.org/hl7.fhir.us.core/3.1.1>
- File in the package: `package/StructureDefinition-us-core-medicationrequest.json`
- Downloaded: 2026-12-09
- SHA-256: `836193b4ccd3584e0b7ace9dfeaa598c6f94aaeda48bfc57deb1441ed5a35c9f` (144,616 bytes)
- Licence (`license` in `package/package.json`): `CC0-1.0`

## `src/sample/specs/us-core/StructureDefinition-us-core-medicationrequest-6.1.0.json`

- Package: `hl7.fhir.us.core` 6.1.0
- Package URL: <https://packages.fhir.org/hl7.fhir.us.core/6.1.0>
- File in the package: `package/StructureDefinition-us-core-medicationrequest.json`
- Downloaded: 2026-12-09
- SHA-256: `2c09bfbc3d7781b3a335853e330b5a4b71661ec9492b1ec6052c711cb2e698bf` (189,112 bytes)
- Licence (`license` in `package/package.json`): `CC0-1.0`

## `src/sample/examples/us-core/MedicationRequest-medicationrequest-coded-oral-axid.json`

- Package: `hl7.fhir.us.core` 6.1.0
- Package URL: <https://packages.fhir.org/hl7.fhir.us.core/6.1.0>
- File in the package: `package/example/MedicationRequest-medicationrequest-coded-oral-axid.json`
- Downloaded: 2026-12-09
- SHA-256: `ca6dfb48e948aa355cec3093ae47578a042d3cd5fe16cb52df71d464b6ab83ac` (3,451 bytes)
- Licence (`license` in `package/package.json`): `CC0-1.0`

## `src/sample/examples/us-core/MedicationRequest-medicationrequest-contained-oral-axid.json`

- Package: `hl7.fhir.us.core` 6.1.0
- Package URL: <https://packages.fhir.org/hl7.fhir.us.core/6.1.0>
- File in the package: `package/example/MedicationRequest-medicationrequest-contained-oral-axid.json`
- Downloaded: 2026-12-09
- SHA-256: `1adaf43eebcea4bb0be05877dd4ff5b1624a4462b0c3ae5a09a4b883c03de6f6` (4,065 bytes)
- Licence (`license` in `package/package.json`): `CC0-1.0`

## `src/sample/examples/us-core/MedicationRequest-medicationrequest-referenced-oral-axid.json`

- Package: `hl7.fhir.us.core` 6.1.0
- Package URL: <https://packages.fhir.org/hl7.fhir.us.core/6.1.0>
- File in the package: `package/example/MedicationRequest-medicationrequest-referenced-oral-axid.json`
- Downloaded: 2026-12-09
- SHA-256: `92c0631c350778de289e6f27c9cbe36ff10a195fa3a3dd5e78e3cfe35d1d1820` (3,056 bytes)
- Licence (`license` in `package/package.json`): `CC0-1.0`

## `src/sample/examples/us-core/MedicationRequest-self-tylenol.json`

- Package: `hl7.fhir.us.core` 6.1.0
- Package URL: <https://packages.fhir.org/hl7.fhir.us.core/6.1.0>
- File in the package: `package/example/MedicationRequest-self-tylenol.json`
- Downloaded: 2026-12-09
- SHA-256: `96e6caa74db1a24e7b0f26c2d3aa280ea477c667561694b48c2e22ba14d022c8` (2,720 bytes)
- Licence (`license` in `package/package.json`): `CC0-1.0`
