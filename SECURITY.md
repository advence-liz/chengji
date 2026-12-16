# Security policy

## Supported versions

Security fixes target the latest `main` branch and the latest development preview. Older commits and local modifications are not separately supported.

## Reporting a vulnerability

Please report suspected vulnerabilities privately using GitHub's **Report a vulnerability** form in the repository's **Security → Advisories** page. Do not open a public issue containing exploit details, credentials, personal notes, attachments or other private data.

Include as much of the following as you can safely share:

- affected commit or version and deployment mode (Web/API, packaged Desktop or Mobile);
- a concise description of the impact and the conditions required to trigger it;
- reproduction steps using synthetic data;
- whether the issue affects authorization boundaries, file writes, credential storage, local runtime isolation, dependency handling or denial of service.

Never include real API keys, session cookies, private notes, personal files or third-party secrets. If you accidentally exposed a credential, revoke it immediately before reporting.

Maintainers will acknowledge the report through GitHub advisories, investigate privately, and coordinate disclosure after a fix is available. Please allow reasonable time for remediation before publishing details.

## Scope notes

- Chengji stores notes and attachments locally in Desktop mode and in your configured database and data directory in Web/API mode. Protect those locations and backups as private data.
- “Local” execution does not mean offline model inference: configured remote model providers receive the context you send. Review the selected notes and tools before confirming an AI action.
- The public GitHub Pages documentation site is static and does not connect to note databases or model services.
