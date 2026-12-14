[Atlassian home](https://www.atlassian.com/)

[Developer](https://developer.atlassian.com/)

Documentation

Resources

[News and Updates](https://developer.atlassian.com/news-and-updates/)

[Get Support](https://developer.atlassian.com/support)

[Sign in](https://developer.atlassian.com/account/login?returnTo=)

[Atlassian home](https://www.atlassian.com/)

[Developer](https://developer.atlassian.com/)

[Get Support](https://developer.atlassian.com/support)

[Sign in](https://developer.atlassian.com/account/login?returnTo=)

DOCUMENTATION

Cloud

Data Center

Resources

[News and Updates](https://developer.atlassian.com/news-and-updates/)

[Get support](https://developer.atlassian.com/support/)

[Sign in](https://developer.atlassian.com/account/login?returnTo=)

[Atlassian home](https://www.atlassian.com/)

[Developer](https://developer.atlassian.com/)

[Sign in](https://developer.atlassian.com/account/login?returnTo=)

DOCUMENTATION

Cloud

Data Center

Resources

[News and Updates](https://developer.atlassian.com/news-and-updates/)

[Get support](https://developer.atlassian.com/support/)

[Sign in](https://developer.atlassian.com/account/login?returnTo=)

Last updated Dec 9, 2026

# Forge Remote essentials

On This Page

- [Remote contract](https://developer.atlassian.com/platform/forge/remote/essentials/#remote-contract)

- [Verifying remote requests](https://developer.atlassian.com/platform/forge/remote/essentials/#verifying-remote-requests)

- [Isolated Cloud support](https://developer.atlassian.com/platform/forge/remote/essentials/#isolated-cloud-support)

- [Data residency eligibility](https://developer.atlassian.com/platform/forge/remote/essentials/#data-residency-eligibility)

- [Best practice for storing data passed to a Forge Remote](https://developer.atlassian.com/platform/forge/remote/essentials/#best-practice-for-storing-data-passed-to-a-forge-remote)

- [Reference materials](https://developer.atlassian.com/platform/forge/remote/essentials/#reference-materials)


There are some key considerations and responsibilities when using Forge Remote.

- [Increased responsibility](https://developer.atlassian.com/platform/forge/remote/essentials/#increased-responsibility)
- [Remote contract](https://developer.atlassian.com/platform/forge/remote/essentials/#remote-contract)
- [Verifying remote requests](https://developer.atlassian.com/platform/forge/remote/essentials/#verifying-remote-requests)
- [Isolated Cloud support](https://developer.atlassian.com/platform/forge/remote/essentials/#isolated-cloud-support)
- [Data residency eligibility](https://developer.atlassian.com/platform/forge/remote/essentials/#data-residency-eligibility)
- [Reference materials](https://developer.atlassian.com/platform/forge/remote/essentials/#reference-materials)

# Increased responsibility

If you decide to integrate remote services with Forge you take on additional responsibilities under the Forge [Shared responsibility model](https://developer.atlassian.com/platform/forge/shared-responsibility-model/).

## Remote contract

This section defines the contract used by remote requests including HTTPS protocol level details, request and response schema.

|  | UI modules | Events and scheduled triggers |
| --- | --- | --- |

| API Architecture | REST | REST |
| Protocol | HTTPS | HTTPS |
| Methods | GET, POST, PUT, PATCH, DELETE | POST |
| Timeout | 25s | 5s |
| Retries | None | 4 (See [Handling retries](https://developer.atlassian.com/platform/forge/remote/sending-product-events/#handling-retries) for more details) |
| Response headers | `Content-Type: application/json`<br> Custom headers: You can also return custom headers in your API response. |

### Method usage

When using invokeRemote in your Forge app's [frontend](https://developer.atlassian.com/apis-reference/ui-api-bridge/invokeRemote) or [backend](https://developer.atlassian.com/platform/forge/runtime-reference/invoke-remote-api), you specify the method and path for the endpoint in the invokeRemote call.

When using Forge Remote with events or a scheduled trigger, the request is automatically routed to the endpoint configured in the manifest using the `POST` method.

### IP address ranges used when invoking remote backends from Forge

When communicating with remote backends, Forge uses IP address ranges as indicated in the **Outgoing Connections** section of [IP addresses and domains for Atlassian cloud apps](https://support.atlassian.com/organization-administration/docs/ip-addresses-and-domains-for-atlassian-cloud-products/#Outgoing-Connections). This information may be important if your app's remote backend is behind a firewall or other network equipment that restricts access based on IP address.

### Request headers

The following headers are added to requests to your remote.

| Header | Required | Description |
| --- | --- | --- |
| `x-b3-traceid` | Yes | The TraceId is 64 or 128-bit in length and indicates the overall ID of the trace. Every span in a trace shares this ID. |
| `x-b3-spanid` | Yes | The SpanId is 64 or 128-bit in length and indicates the position of the current operation in the trace tree. The value should not be interpreted: it may or may not be derived from the value of the TraceId. |
| `authorization` | Yes | The [Forge Invocation Token (FIT)](https://developer.atlassian.com/platform/forge/remote/essentials/#the-forge-invocation-token--fit-) is passed as a bearer token. |
| `x-forge-oauth-system` | No | The app system token. This is used to [call Atlassian app REST APIs](https://developer.atlassian.com/platform/forge/apis-reference/product-rest-api-reference) from your remote backend. This header is included only if `endpoint.auth.appSystemToken` or `remotes.auth.appSystemToken` is `true` in the app's manifest. Which property applies depends on how the remote is invoked: `endpoint.auth` is used for [frontend](https://developer.atlassian.com/platform/forge/remote/calling-from-frontend) and trigger invocations, while `remotes.auth` is used for [function-to-remote](https://developer.atlassian.com/platform/forge/remote/calling-from-function) invocations. This token is guaranteed to be valid for a min TTL of 2 hours. |
| `x-forge-oauth-user` | No | The app's user token. This is used to [call Atlassian app REST APIs](https://developer.atlassian.com/platform/forge/apis-reference/product-rest-api-reference) from your remote backend on behalf of a user. This header is included only if your app manifest has the following configured:<br> <br>- `endpoint.auth.appUserToken` or `remotes.auth.appUserToken` is `true`. Which property applies depends on how the remote is invoked: `endpoint.auth` is used for [frontend](https://developer.atlassian.com/platform/forge/remote/calling-from-frontend) and trigger invocations, while `remotes.auth` is used for [function-to-remote](https://developer.atlassian.com/platform/forge/remote/calling-from-function) invocations.<br>- At least one user scope required by your app is defined (for example, `read:confluence-content.summary` for Confluence apps).<br> This token has a max [TTL of 4 hours](https://developer.atlassian.com/changelog/#CHANGE-2160). It is only sent for invocations that have a user in session, so it is not delivered to [scheduled trigger](https://developer.atlassian.com/platform/forge/remote/scheduled-triggers) invocations. |

# OAuth tokens must be treated as opaque

OAuth tokens provided for FRC (and JWT claims within) need to be treated as Opaque and do not form part of any Published API specification. If your remote requires access to properties such as the cloudId, it can retrieve them by parsing the [Forge Invocation Token (FIT)](https://developer.atlassian.com/platform/forge/remote/essentials/#the-forge-invocation-token--fit-).

As an example:

```
Copy
1x-b3-traceid: a523b7549f0b88c9
2x-b3-spanid: 2a2436c64727923f
3authorization: Bearer ${FIT}
4x-forge-oauth-system: ${OAuth-System-Token}
5x-forge-oauth-user: ${OAuth-User-Token}
6header1: value ## Set custom headers when invoking your remote from a UI module
7
```

### Errors

Requests that exceed the timeout or do not return a 2xx HTTP Status Code, will be considered as a failure and will appear in the developer console metrics. See [Remote observability](https://developer.atlassian.com/platform/forge/remote/observability) for more on metrics and logging.

| HTTP Status Code | Description |
| --- | --- |
| 2xx | The remote successfully processed the request. |
| 3xx | Redirects are not supported and are treated as an error status code. |
| 401 | The JWT token validation failed. |

### The Forge Invocation Token (FIT)

Requests to your remote backend will include a Forge Invocation Token (FIT) as a bearer token in the authorization header. The FIT includes important information about the invocation context and should be used to verify that the request came from Atlassian and is intended for your app.

The Forge Invocation Token contains a JSON object with the following properties:

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `app` | `object` | Yes | Information about the app and installation context. |
| `app.installationId` | `string` | Yes | Represents the installation of an app in a site or workspace. <br> <br>Use this value as the key for remote storage.<br> <br>The value does not change on app upgrades but **will change** when reinstalling an app (either directly or as part of a site recreation or whole product import). See [Recovering data if installationId changes](https://developer.atlassian.com/platform/forge/remote/essentials/#recovering-data-if-installationid-changes).<br> <br>Example: `ari:cloud:ecosystem::installation/0a3a7799-53ae-4a5b-9e7e-03338980abb5` |
| `app.apiBaseUrl` | `url` | Yes | API base URL where all Atlassian app API requests should be routed.<br>Example: `https://api.atlassian.com/ex/confluence/4c822e2f-510f-48b9-b8d2-8419d0932949` |
| `app.id` | `string` | Yes | The Forge application ID. This should match the value in your Forge `manifest.yml` file.<br>Example: `ari:cloud:ecosystem::app/77334c21-3dd0-474f-a53f-28b4eeee5a71` |
| `app.version` | `string` | Yes | [**\*DEPRECATED\***](https://developer.atlassian.com/changelog/#CHANGE-2433): The app `app.version` value used by some internal Atlassian services. To invoke your actual app version, use `app.appVersion` instead. The `app.version` field will be removed on September 24, 2025. <br>Example: `1` |
| `app.appVersion` | `string` | Yes | The Forge application version being invoked.<br>Example: `2.0.0` |
| `app.environment` | `object` | Yes | Information about the environment the app is running in. |
| `app.environment.type` | `string` | Yes | The Forge environment type that this invocation was generated for.<br>Examples: `DEVELOPMENT`, `STAGING`, `PRODUCTION` |
| `app.environment.id` | `string` | Yes | The Forge environment id that this invocation was generated for.<br>Example: `ari:cloud:ecosystem::environment/3bb5deab-afcd-4140-9be4-f837b4b14b2c` |
| `app.module` | `object` | Yes | Information about the module that initiated this remote call. |
| `app.module.type` | `string` | Yes | The module type initiating the remote call. This will be the module type, such as `xen:macro` for front-end invocations. Otherwise, it will be `core:endpoint`. To determine the type of module that specified the remote resolver, see `payload.context.extension.type`.<br>Example: `core:endpoint` |
| `app.module.key` | `string` | Yes | The Forge module key for this endpoint.<br>Example: `forge-remote-app-boot` |
| `app.license` | `object` | No | Contains information about the license of the app. This field is only present for paid apps in the production environment. <br>`license` is `undefined` for free apps, apps in `DEVELOPMENT` and `STAGING` environments (unless overridden by [internal testing](https://developer.atlassian.com/platform/marketplace/listing-forge-apps/#testing-your-app-with-different-license-states)) and apps that are not listed on the Atlassian Marketplace. |
| `app.license.active` | `boolean` | No | Specifies if the license is active. **Note:** `app.license.isActive` is still available but deprecated; use `app.license.active` instead. |
| `app.license.billingPeriod` | `string` | No | Represents the app's billing period. |
| `app.license.capabilitySet` | `string` | No | Indicates the capability set associated with the app's current license edition. Possible values are `capabilityStandard` or `capabilityAdvanced`. |
| `app.license.ccpEntitlementId` | `string` | No | Represents entitlement id of license if billing system is Commerce Cloud Platform |
| `app.license.ccpEntitlementSlug` | `string` | No | Represents entitlement number of license if billing system is Commerce Cloud Platform |
| `app.license.isEvaluation` | `boolean` | No | A flag indicating whether the app is being used under an evaluation license. |
| `app.license.subscriptionEndDate` | `string (date-time)` | No | The date and time when the subscription ends, in ISO 8601 format. Example: `2026-12-08T00:00:00.000Z` |
| `app.license.supportEntitlementNumber` | `null` | No | Deprecated in favour of `app.license.ccpEntitlementSlug` and, as such, the value will always be `null` |
| `app.license.trialEndDate` | `string (date-time)` | No | The date and time when the trial period ends, in ISO 8601 format. Example: `2027-06-08T00:00:00.000Z` |
| `app.license.type` | `string` | No | Indicates the type of license. Possible values include, but are not limited to `COMMERCIAL`, `COMMUNITY`, `ACADEMIC`, and `DEVELOPER`. |
| `app.license.modes` | `[string]` | No | Specifies additional license modes that apply to this installation, indicating how the license can be evaluated. Currently, the only possible value is `USER_ACCESS`. |
| `app.installation` | `object` | Yes | Information about app installations. |
| `app.installation.id` | `string` | Yes | Identifier for the specific installation of an app. This is the value that any remote storage should be keyed against.<br>Example: `ari:cloud:ecosystem::installation/75969db9-dc7b-4798-9715-bd098ac0d9d1` |
| `app.installation.contexts` | `[object]` | Yes | The list of contexts where the app is installed. Each item in the list is an object as defined below. |
| `app.installation.contexts.name` | `string` | Yes | Name of the context where app is installed. |
| `app.installation.contexts.apiBaseUrl` | `url` | Yes | API base URL where all Atlassian app API requests should be routed.<br>Example: `https://api.atlassian.com/ex/confluence/4c822e2f-510f-48b9-b8d2-8419d0932949` |
| `app.installation.contexts.cloudId` | `string` | No | Identifies the cloud site (a.k.a. tenant) for this context. Only present for Jira and Confluence contexts, and not for Bitbucket contexts.<br> <br>It is a stable identifier and does not change upon app re-installation or site data recovery.<br> <br>Example: `d0d52620-3203-4cfa-8db5-f2587155f0dd` |
| `app.installation.contexts.workspaceId` | `string` | No | Identifies the Bitbucket workspace for this context. Only present for Bitbucket contexts.<br> <br>It is a stable identifier and does not change upon app re-installation or site data recovery.<br> <br>Example: `b7ea02c9-0871-4858-a2a6-a190d7de977c` |
| `context` | `object` | No | The context depends on how the app is using Forge Remote.<br> When invoked from a frontend function, it will contain context describing the module that invoked it.<br> When invoked from a backend function, it will contain only `context.cloudId` for Jira and Confluence apps, and will be an empty object otherwise. |
| `context.cloudId` | `string` | No | Identifies a single cloud site (a.k.a. tenant) in Forge. Sometimes referred to as `siteId` or `tenantId`. Sits below the organisation ID but above the workspace ID. <br> <br>Applicable only to Jira and Confluence apps.<br> <br>It is a stable identifier and does not change upon app re-installation or site data recovery.<br> <br>Example: `d0d52620-3203-4cfa-8db5-f2587155f0dd` |
| `context.workspaceId` | `string` | No | Identifies a single Bitbucket workspace and is only applicable to Bitbucket apps.<br> <br>It is a stable identifier and does not change upon app re-installation or site data recovery.<br> <br>Example: `{b7ea02c9-0871-4858-a2a6-a190d7de977c}` |
| `context.siteUrl` | `string` | No | Human‑readable base URL of the tenant where the invocation happened. <br> <br>If available, you can use it to cross-reference between Connect and Forge when migrating.<br> <br>Example: `https://pbray2.jira-dev.com` |
| `principal` | `string` |  | The identifier for the user who invoked the app. UI modules only. When an admin is impersonating another user (for example, via **Log in as user**), this is the impersonated user's account ID. |
| `actorAccountId` | `string` | No | The admin account ID of the actor performing the invocation when admin impersonation is in progress (for example, via **Log in as user**). Only present while impersonation is occurring.<br>Example: `655362:312d3308-8954-42b0-aa38-771a10c88656` |
| `icLabel` | `string` | No | The presence of this field means the request originated from an Isolated Cloud environment. Use this field to determine the JWKS URL to validate the request and, if using [Forge Storage](https://developer.atlassian.com/platform/forge/storage-reference), the Storage URL. <br> <br>See [Isolated Cloud support](https://developer.atlassian.com/platform/forge/remote/essentials/#isolated-cloud-support).<br> <br>Example: `orange` |

Example:

```
Copy
1{
2  "app": {
3    "id": "ari:cloud:ecosystem::app/8db33809-1f32-48bb-8c52-5877dab48107",
4    "version": "16",
5    "appVersion": "16.0.1",
6    "installationId": "ari:cloud:ecosystem::installation/0a3a7799-53ae-4a5b-9e7e-03338980abb5",
7    "apiBaseUrl": "https://api.stg.atlassian.com/ex/confluence/d0d52620-3203-4cfa-8db5-f2587155f0dd",
8    "installation": {
9      "id": "ari:cloud:ecosystem::installation/0a3a7799-53ae-4a5b-9e7e-03338980abb5",
10      "contexts": [\
11        {\
12          "name": "confluence",\
13          "apiBaseUrl": "https://api.stg.atlassian.com/ex/confluence/d0d52620-3203-4cfa-8db5-f2587155f0dd",\
14          "cloudId": "d0d52620-3203-4cfa-8db5-f2587155f0dd"\
15        },\
16        {\
17          "id": "ari:cloud:bitbucket::workspace/b7ea02c9-0871-4858-a2a6-a190d7de977c",\
18          "name": "bitbucket",\
19          "apiBaseUrl": "https://api.bitbucket.org",\
20          "workspaceId": "b7ea02c9-0871-4858-a2a6-a190d7de977c"\
21        }\
22      ]
23    },
24    "environment": {
25      "type": "DEVELOPMENT",
26      "id": "ari:cloud:ecosystem::environment/8db33809-1f32-48bb-8c52-5877dab48107/aa911f10-c54b-4b93-9e27-dd2947840b9e"
27    },
28    "module": {
29      "type": "xen:macro",
30      "key": "forge-remote-app-boot"
31    },
32    "license": {
33      "active": true,
34      "billingPeriod": "MONTHLY",
35      "capabilitySet": "capabilityAdvanced",
36      "ccpEntitlementId": "5e176cc2-6fa0-3c7b-8fc4-302443a16e86",
37      "ccpEntitlementSlug": "X-3SH-1A6-33A-AS0",
38      "isEvaluation": false,
39      "subscriptionEndDate": "2026-12-08T00:00:00.000Z",
40      "supportEntitlementNumber": null,
41      "trialEndDate": "2027-06-08T00:00:00.000Z",
42      "type": "commercial",
43      "modes": ["USER_ACCESS"]
44    }
45  },
46  "context": {
47    "localId": "4654fa12-4c7c-4792-95a9-6019edb27953",
48    "cloudId": "d0d52620-3203-4cfa-8db5-f2587155f0dd",
49    "moduleKey": "forge-remote-app-boot",
50    "siteUrl": "https://pbray2.jira-dev.com",
51    "extension": {
52      "type": "macro",
53      "content": {
54        "id": "5341185"
55      },
56      "space": {
57        "key": "~655362312d3308895442b0aa38771a10c88656",
58        "id": "65538"
59      },
60      "isEditing": false,
61      "references": []
62    }
63  },
64  "principal": "655362:312d3308-8954-42b0-aa38-771a10c88656",
65  "icLabel": "orange",
66  "aud": "ari:cloud:ecosystem::app/8db33809-1f32-48bb-8c52-5877dab48107",
67  "iss": "forge/invocation-token",
68  "iat": 1700175149,
69  "nbf": 1700175149,
70  "exp": 1700175174,
71  "jti": "d8a496253ec8c18a54631e4c82cbedd5d0ae8570"
72}
73
```

## Verifying remote requests

If you implement a remote backend, you take on additional responsibilities under the Forge [Shared responsibility model](https://developer.atlassian.com/platform/forge/shared-responsibility-model/).

You must ensure that you:

- Validate all JWT Forge Invocation Tokens provided to your remote endpoint in an authorization header against the following JWKS to ensure that they originated from Atlassian Forge and were intended for an audience of your Application ID.
- Validate that the `app.id` claim in the FIT matches an app ID from a trusted source, such as the Forge developer console, rather than relying on the value in the token itself.
- Never share or log any OAuth access tokens provided.

To help illustrate the requirements for the above, here is some sample code in both [Javascript](https://bitbucket.org/atlassian/forge-remote-nodejs/src/main/src/validateAuthHeader.js) and [Java](https://bitbucket.org/atlassian/forge-remote-spring-boot/src/main/src/main/java/com/atlassian/frc/FITValidator.java), which is available from the linked repos.

Example code in Java:

```
Copy
1@Component
2public class FITValidator {
3
4    @Value("${jwks.endpoint:https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json}")
5    private String jwksUrl;
6
7    @Value("${appId}")
8    private String appId;
9
10    public void validate(String invocationToken) throws InvalidJwtException {
11        var httpsJwks = new HttpsJwks(jwksUrl);
12        var httpsJwksKeyResolver = new HttpsJwksVerificationKeyResolver(httpsJwks);
13        var jwtConsumer = new JwtConsumerBuilder()
14                .setVerificationKeyResolver(httpsJwksKeyResolver)
15                .setExpectedAudience(appId)
16                .setExpectedIssuer("forge/invocation-token")
17                .build();
18
19        jwtConsumer.process(invocationToken);
20    }
21}
22
```

Example code in Javascript:

```
Copy
1export const validateContextToken = async (invocationToken, appId) => {
2  const jwksUrl =
3    "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json";
4  const JWKS = jose.createRemoteJWKSet(new URL(jwksUrl));
5
6  const payload = await jose.jwtVerify(invocationToken, JWKS, {
7    audience: appId,
8    issuer: "forge/invocation-token",
9  });
10  return payload;
11};
12
```

## Isolated Cloud support

The same app can be deployed to Commercial and Isolated Cloud (IC) environments. The `icLabel` claim in the FIT indicates whether a request originates from a Commercial or IC environment.

Because of this, you can no longer determine the JWKS URL (required) and Storage URLs (optional if using [Forge Storage](https://developer.atlassian.com/platform/forge/storage-reference)) based solely on `appId`. There are two implementation options:

1. Store a mapping between `icLabel` and URL, though this would need to be updated when new ICs are introduced.
2. Construct the URL using a URL template (recommended).

**Security critical**: To prevent URL injection attacks, you **must** validate that the `icLabel` matches the regex `^[a-z0-9_-]{1,50}$` before inserting it into the JWKS URL. The validation flow should be:

1. Extract `icLabel` from the FIT (before validation).
2. Validate `icLabel` format against the regex.
3. Construct the JWKS URL using the validated `icLabel`.
4. Validate the FIT token against that JWKS endpoint.

To support IC, add `isolatedCloud` URL templates alongside your existing commercial app config:

```
Copy
1export default [\
2  {\
3    appId: "ari:cloud:ecosystem::app/COMMERCIAL_APP_ID",\
4    isolatedCloud: {\
5      jwksUrlTemplate: "https://some-domain.{IC_LABEL}.net/some-path.json",\
6      storageUrlTemplate: "https://some-domain.{IC_LABEL}.net/some-path",\
7    },\
8  },\
9];
10
```

The JWKS and Storage domains and paths will be provided as part of onboarding your app to IC.

## Data residency eligibility

When an app contains a `remotes` declaration, Forge will (by default) assume the app is storing in-scope end-user data on a remote backend.

To qualify for the `PINNED` status, you must explicitly declare that your remote backend does not store in-scope End-User Data. Alternatively, apps can still achieve `PINNED` status if they store in-scope End-User Data on a remote backend configured with region-specific URLs. To meet data residency requirements, update the manifest file by defining region-specific `baseUrl` values and marking them with `inScopeEUD: true` to ensure compliance with data residency standards. See [Remotes](https://developer.atlassian.com/platform/forge/manifest-reference/remotes/#data-residency) for specific instructions on how to do this in your manifest.

For more details about in-scope End-User Data and the `PINNED` status for apps, see [Data residency](https://developer.atlassian.com/platform/forge/data-residency/).

## Best practice for storing data passed to a Forge Remote

We strongly advise to store data against `installationId` because it is guaranteed to always be available for all apps, and other identifiers may not be available in the future. If you are using `cloudId` (for Jira and Confluence apps) or `workspaceId` (for Bitbucket apps), do so with caution and monitor the [Forge Changelog](https://developer.atlassian.com/platform/forge/changelog) in case identifiers change.

### Migrating from Connect to Forge

During migration, you’ll often need to cross-reference stored data between your Connect and Forge apps. Because `installationId` only applies to Forge apps, and most Connect apps store data against `clientKey`, Forge has temporarily made `clientKey` available in Forge until Connect reaches end-of-support. For more details, see the [changelog announcement](https://developer.atlassian.com/changelog/#CHANGE-3115) and the migration guide at [Retrieving the Connect clientKey in Forge](https://developer.atlassian.com/platform/adopting-forge-from-connect/migrate-connect-clientkey).

### Recovering data if `installationId` changes

If you reinstall an app the `installationId` will change. Reinstallation occurs either directly (when running `forge install` followed by `forge uninstall`) or through recovery operations that involve site recreation or whole product imports.

App upgrades (minor or major) do not change the value of `installationId`.

Because of this, we are aware that storing data against `installationId` isn’t ideal and does require manual intervention when the value changes.

#### Recovering data stored remotely

For data stored in your own data store, you must manually map the old `installationId` to the new `installationId`. You can find the new `installationId` in the FIT token claims of recent invocations as you did before or by contacting Atlassian support.

#### Recovering data stored using Forge Storage

If you are using [Forge Storage](https://developer.atlassian.com/platform/forge/storage/), reinstalling the app creates a distinct installation and does not automatically restore data from the previous installation. This process currently supports recovery only of retained Forge-hosted storage data from an app uninstalled from the site. Data created in a replacement installation is not carried over or merged into the recovered installation; before asking the customer to uninstall a replacement, see [Recover an app installation](https://developer.atlassian.com/platform/forge/recover-app-installation/) for the informed-consent and data-preservation steps. Recovery requires the app to be uninstalled from the site. If the app has already been reinstalled, the replacement must be uninstalled before submitting a recovery request. Do not reinstall while the recovery request is being processed. For Forge-hosted storage retention details, see [Hosted storage data lifecycle - App reinstallation](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/#app-reinstallation).

## Reference materials

Forge Remote makes particular use of some `manifest.yml` sections and properties, runtime APIs, and data structures you might not have encountered before.

| Content area | Reference |
| --- | --- |
| **Forge Remote**<br>**reference** | - [endpoint](https://developer.atlassian.com/platform/forge/manifest-reference/endpoint) section of the manifest<br>- [invokeRemote](https://developer.atlassian.com/platform/forge/apis-reference/ui-api-bridge/invokeRemote) UI bridge function<br>- [invokeRemote](https://developer.atlassian.com/platform/forge/runtime-reference/invoke-remote-api/) backend function<br>- [Forge Remote invocation contract](https://developer.atlassian.com/platform/forge/forge-remote-invocation-contract) specification, including the Forge Invocation Token (FIT) definition |
| **Other related reference** | - [remotes](https://developer.atlassian.com/platform/forge/manifest-reference/remotes) section of the manifest<br>- [Forge storage GraphQL API](https://developer.atlassian.com/platform/forge/remote/accessing-storage/#Calling-the-Forge-Storage-GraphQL-APIs)<br>- [Trigger](https://developer.atlassian.com/platform/forge/manifest-reference/modules/trigger) module (used to handle events)<br>- The Forge [Shared responsibility model](https://developer.atlassian.com/platform/forge/shared-responsibility-model) |

Rate this page:

Unusable

Poor

Okay

Good

Excellent

New message

Customer Service Assistant