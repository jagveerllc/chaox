{{- /* This file is a copy: change it in the shared packages' repository (shared/), whose tools/repos.py keeps every copy the same. */ -}}
{{/*
What the charts of all services have in common. A chart says what is its own in six templates, which _helpers.tpl defines. Each may
be empty:

  chaox.own.secretKeys   the Secret's keys besides the common ones, a YAML list like chaox.secretKeys below
  chaox.own.env          environment of the API and the worker (dict "root" $ "role" "api" or "worker" "secretName" the Secret's)
  chaox.own.settings     settings for appsettings.extra.json that a variable can't hold, as YAML
  chaox.own.frontendEnv  environment of the web app's nginx
  chaox.own.routes       paths besides the common ones, a YAML list like chaox.routes below
  chaox.own.hosts        hosts besides the app's, a YAML list of { name, host, path, service, port }, with "parentRefs" for a
                         listener of its own in the Gateway
*/}}

{{/* ---- Names and labels ---- */}}

{{- define "chaox.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "chaox.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* The name of a component's resources. Usage: include "chaox.componentName" (list $ "backend") */}}
{{- define "chaox.componentName" -}}
{{- printf "%s-%s" (include "chaox.fullname" (index . 0)) (index . 1) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "chaox.selectorLabels" -}}
app.kubernetes.io/name: {{ include "chaox.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "chaox.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "chaox.selectorLabels" . }}
app.kubernetes.io/version: {{ include "chaox.imageTag" (dict "root" . "image" dict) | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: chaox
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/* Usage: include "chaox.componentLabels" (dict "root" $ "component" "backend") */}}
{{- define "chaox.componentLabels" -}}
{{ include "chaox.labels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "chaox.componentSelectorLabels" -}}
{{ include "chaox.selectorLabels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/* The ServiceAccount of the API and the worker. */}}
{{- define "chaox.serviceAccountName" -}}
{{- .Values.serviceAccount.name | default (ternary (include "chaox.fullname" .) "default" .Values.serviceAccount.create) }}
{{- end }}

{{/* The migration Job's. The chart creates it as a hook, because a first install has no other yet. */}}
{{- define "chaox.migrationServiceAccountName" -}}
{{- $name := .Values.database.migrationJob.serviceAccount.name }}
{{- if .Values.serviceAccount.create }}
{{- $name | default (include "chaox.componentName" (list . "migrate")) }}
{{- else }}
{{- $name | default (include "chaox.serviceAccountName" .) }}
{{- end }}
{{- end }}

{{/* ---- Images ---- */}}

{{/* Usage: include "chaox.imageTag" (dict "root" $ "image" .Values.backend.image) */}}
{{- define "chaox.imageTag" -}}
{{- .image.tag | default .root.Values.image.tag | default .root.Chart.AppVersion }}
{{- end }}

{{/* Usage: include "chaox.image" (dict "root" $ "name" "chaox-backend" "image" .Values.backend.image) */}}
{{- define "chaox.image" -}}
{{- $repository := .image.repository }}
{{- if not $repository }}
{{- $registry := required (printf "global.imageRegistry is required: the registry that holds %s (or set its image.repository)" .name) (.root.Values.global.imageRegistry | trim | trimSuffix "/") }}
{{- $repository = compact (list $registry .root.Values.image.repositoryPrefix .name) | join "/" }}
{{- end }}
{{- if .image.digest }}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" .image.digest) }}
{{- fail "An image digest must be sha256 followed by a colon and 64 lowercase hex characters" }}
{{- end }}
{{- printf "%s@%s" $repository .image.digest }}
{{- else }}
{{- printf "%s:%s" $repository (include "chaox.imageTag" .) }}
{{- end }}
{{- end }}

{{- define "chaox.imagePullSecrets" -}}
{{- with .Values.global.imagePullSecrets }}
imagePullSecrets:
  {{- range . }}
  - name: {{ if kindIs "string" . }}{{ . }}{{ else }}{{ .name }}{{ end }}
  {{- end }}
{{- end }}
{{- end }}

{{/* ---- Addresses ---- */}}

{{/* Where people open the app. Without a host it is the address that NOTES gives for port-forwarding. */}}
{{- define "chaox.publicUrl" -}}
{{- if .Values.config.publicUrl }}
{{- .Values.config.publicUrl | trimSuffix "/" }}
{{- else if and .Values.ingress.enabled .Values.ingress.hosts }}
{{- printf "%s://%s" (ternary "https" "http" (not (empty .Values.ingress.tls))) (first .Values.ingress.hosts) }}
{{- else if and .Values.httpRoute.enabled .Values.httpRoute.hostnames }}
{{- printf "https://%s" (first .Values.httpRoute.hostnames) }}
{{- else }}
{{- "http://localhost:8080" }}
{{- end }}
{{- end }}

{{/* scheme://host[:port] of a URL. */}}
{{- define "chaox.origin" -}}
{{- $url := urlParse . }}
{{- printf "%s://%s" $url.scheme $url.host }}
{{- end }}

{{/* A Service's address inside the cluster, from any namespace. Usage: include "chaox.serviceUrl" (list $ "backend" 8080) */}}
{{- define "chaox.serviceUrl" -}}
{{- $root := index . 0 }}
{{- printf "http://%s.%s.svc.%s:%v" (include "chaox.componentName" (list $root (index . 1))) $root.Release.Namespace $root.Values.clusterDomain (index . 2) }}
{{- end }}

{{/* The API as the web app's nginx reaches it. */}}
{{- define "chaox.backendUrl" -}}
{{- .Values.frontend.apiUpstream | default (include "chaox.serviceUrl" (list . "backend" .Values.backend.service.port)) }}
{{- end }}

{{/* Whether requests come through nginx alone, so that it has to pass on those for the API. */}}
{{- define "chaox.frontendProxies" -}}
{{- if not (or .Values.ingress.enabled .Values.httpRoute.enabled) }}true{{ end }}
{{- end }}

{{/*
What the Ingress or HTTPRoute sends to the API. Everything else is the web app's. The health endpoints stay inside: probes reach
the pods themselves. "exact" is for one address, without what is below it. With "service" and "port" it is another component's.
*/}}
{{- define "chaox.routes" -}}
- { path: /api }
{{- if not (has "chaox" (list "accounts" "administration")) }}
- { path: /mcp, exact: true }
- { path: /.well-known/oauth-protected-resource }
{{- end }}
{{ include "chaox.own.routes" . }}
{{- end }}

{{/* ---- Database ---- */}}

{{/* Effective migration mode: startup | job | skip */}}
{{- define "chaox.migrateMode" -}}
{{- $mode := .Values.database.migrate }}
{{- if eq $mode "auto" }}
{{- ternary "startup" "job" .Values.postgresql.enabled }}
{{- else }}
{{- $mode }}
{{- end }}
{{- end }}

{{/* Usage: include "chaox.database.env" (dict "root" $ "secretName" $secret), with "maxPoolSize" for a component that has its own */}}
{{- define "chaox.database.env" -}}
{{- $bundled := .root.Values.postgresql.enabled }}
{{- $db := ternary .root.Values.postgresql .root.Values.externalDatabase $bundled }}
{{- $own := or $bundled (empty $db.existingSecret) }}
- name: Database__Host
  value: {{ $bundled | ternary (include "chaox.database.bundledHost" .root) $db.host | quote }}
- name: Database__Port
  value: {{ $bundled | ternary 5432 $db.port | quote }}
- name: Database__Name
  value: {{ $bundled | ternary $db.database $db.name | quote }}
- name: Database__Username
  value: {{ $db.username | quote }}
- name: Database__SslMode
  value: {{ $bundled | ternary "Disable" $db.sslMode | quote }}
- name: Database__Password
  {{- include "chaox.secretKeyRef" (dict "name" ($own | ternary .secretName $db.existingSecret) "key" ($own | ternary "database-password" ($db.passwordKey | default "database-password")) "optional" false) | nindent 2 }}
{{- with .maxPoolSize | default .root.Values.externalDatabase.maxPoolSize }}
- name: Database__MaxPoolSize
  value: {{ . | quote }}
{{- end }}
{{- end }}

{{- define "chaox.database.bundledHost" -}}
{{- printf "%s.%s.svc.%s" (include "chaox.componentName" (list . "postgresql")) .Release.Namespace .Values.clusterDomain }}
{{- end }}

{{/* ---- Secrets ---- */}}

{{/* The Secret that the pods read: the chart's own, or secrets.existingSecret. */}}
{{- define "chaox.secretName" -}}
{{- default (include "chaox.fullname" .) .Values.secrets.existingSecret }}
{{- end }}

{{/*
The Secret's keys besides the database's password, and the setting each one is for. "needed" says that these values do need it,
and "by" which one does: then the key has to be there, and otherwise the setting is left out. The chart's own Secret takes a key
from the value of the same name (accounts-client-secret from secrets.accountsClientSecret). One that is "generated" is made up
with that many characters when it is first needed, and then kept.
*/}}
{{- define "chaox.secretKeys" -}}
{{- if not (has "chaox" (list "accounts" "administration")) }}
- { key: accounts-client-secret, setting: Accounts__ClientSecret, needed: true, by: Accounts }
{{- end }}
{{- /* Of an app that signs links or keeps tokens of other services. */}}
{{- if hasKey .Values.secrets "signingSecret" }}
- { key: signing-secret, setting: App__SigningSecret, needed: true, generated: 48 }
{{- end }}
{{- with .Values.config.ai }}
- { key: ai-api-key, setting: Ai__ApiKey, needed: {{ has .provider (list "gemini" "anthropic") }}, by: config.ai.provider }
{{- end }}
{{ include "chaox.own.secretKeys" . }}
{{- end }}

{{/* The value of a Secret key under secrets: ai-api-key is aiApiKey. */}}
{{- define "chaox.secretValue" -}}
{{- . | camelcase | untitle }}
{{- end }}

{{/* Data of the chart's own Secret. Only keys with a value are in it. */}}
{{- define "chaox.secretData" -}}
{{- $root := . }}
{{- $keys := include "chaox.secretKeys" . | fromYamlArray }}
{{- if .Values.postgresql.enabled }}
{{- $keys = append $keys (dict "key" "database-password" "generated" 32) }}
{{- else }}
{{- $keys = append $keys (dict "key" "database-password") }}
{{- end }}
{{- $live := (lookup "v1" "Secret" .Release.Namespace (include "chaox.fullname" .) | default dict).data | default dict }}
{{- range $keys }}
{{- $value := index $root.Values.secrets (include "chaox.secretValue" .key) }}
{{- if $value }}
{{ .key }}: {{ $value | b64enc | quote }}
{{- else if .generated }}
{{ .key }}: {{ get $live .key | default (randAlphaNum (int .generated) | b64enc) | quote }}
{{- end }}
{{- end }}
{{- /* The ones from before, only while they are needed. */}}
{{- if gt (len (.Values.secrets.previousSigningSecrets | default list)) 3 }}
{{- fail "at most three previous signing secrets are supported" }}
{{- end }}
{{- range $i, $previous := .Values.secrets.previousSigningSecrets }}
previous-signing-secret-{{ $i }}: {{ $previous | b64enc | quote }}
{{- end }}
{{- end }}

{{/* Usage: include "chaox.secretKeyRef" (dict "name" $secretName "key" "ai-api-key" "optional" true) */}}
{{- define "chaox.secretKeyRef" -}}
valueFrom:
  secretKeyRef:
    name: {{ .name }}
    key: {{ .key }}
    optional: {{ .optional }}
{{- end }}

{{/* ---- Settings ---- */}}

{{/* Environment of the API and the worker. Usage: include "chaox.backend.env" (dict "root" $ "role" "api") */}}
{{- define "chaox.backend.env" -}}
{{- $root := .root }}
{{- $secret := include "chaox.secretName" $root }}
- name: ASPNETCORE_ENVIRONMENT
  value: {{ $root.Values.config.environment | quote }}
{{- if hasKey $root.Values "worker" }}
- name: App__Role
  value: {{ .role | quote }}
{{- end }}
- name: Database__Migrate
  value: {{ and (eq .role "api") (eq (include "chaox.migrateMode" $root) "startup") | ternary "startup" "skip" | quote }}
{{- include "chaox.database.env" (dict "root" $root "secretName" $secret) | trim | nindent 0 }}
{{- include "chaox.settings.env" $root | trim | nindent 0 }}
{{- range include "chaox.secretKeys" $root | fromYamlArray }}
- name: {{ .setting }}
  {{- include "chaox.secretKeyRef" (dict "name" $secret "key" .key "optional" (not .needed)) | nindent 2 }}
{{- end }}
{{- if hasKey $root.Values.secrets "signingSecret" }}
{{- range $i := until 3 }}
- name: App__PreviousSigningSecrets__{{ $i }}
  {{- include "chaox.secretKeyRef" (dict "name" $secret "key" (printf "previous-signing-secret-%d" $i) "optional" true) | nindent 2 }}
{{- end }}
{{- end }}
{{- include "chaox.own.env" (dict "root" $root "role" .role "secretName" $secret) | trim | nindent 0 }}
{{- end }}

{{/* What the server reads last, from /app/config/appsettings.extra.json. */}}
{{- define "chaox.extraSettings" -}}
{{- mergeOverwrite (include "chaox.own.settings" . | fromYaml) (deepCopy .Values.config.extraAppSettings) | toPrettyJson }}
{{- end }}

{{/* The files in the server's /app/config. */}}
{{- define "chaox.configFiles" -}}
appsettings.extra.json: |
  {{- include "chaox.extraSettings" . | nindent 2 }}
{{- /* Accounts' plans. They are a file of their own because settings from two places would be mixed. */}}
{{- with .Values.catalog }}
catalog.json: |
  {{- toPrettyJson .json | nindent 2 }}
{{- end }}
{{- end }}

{{/* ---- Checks ---- */}}

{{/* What the schema can't check because it takes several values. The app checks its own settings when it starts. */}}
{{- define "chaox.validate" -}}
{{- include "chaox.settings.validate" . }}
{{- $root := . }}
{{- $v := .Values }}
{{- range $component := list "backend" "frontend" }}
{{- $w := index $v $component }}
{{- if ge (int $w.shutdownDelaySeconds) (int $w.terminationGracePeriodSeconds) }}
{{- fail (printf "%s.terminationGracePeriodSeconds must be longer than %s.shutdownDelaySeconds (it covers the wait and the shutdown after it)" $component $component) }}
{{- end }}
{{- end }}
{{- /* Without a needed key, pods would wait in CreateContainerConfigError. */}}
{{- range include "chaox.secretKeys" . | fromYamlArray }}
{{- $value := include "chaox.secretValue" .key }}
{{- if and .needed (not .generated) (not $v.secrets.existingSecret) (not (index $v.secrets $value)) }}
{{- fail (printf "%s needs secrets.%s (or secrets.existingSecret)" .by $value) }}
{{- end }}
{{- end }}
{{- if $v.postgresql.enabled }}
{{- if eq $v.database.migrate "job" }}
{{- fail "database.migrate=job needs an external database: hooks run before the bundled PostgreSQL exists. Use auto or startup." }}
{{- end }}
{{- else }}
{{- if not $v.externalDatabase.host }}
{{- fail "postgresql.enabled=false needs externalDatabase.host" }}
{{- end }}
{{- if not (or $v.externalDatabase.existingSecret $v.secrets.existingSecret $v.secrets.databasePassword) }}
{{- fail "An external database needs a password: set externalDatabase.existingSecret, secrets.existingSecret or secrets.databasePassword" }}
{{- end }}
{{- end }}
{{- if and $v.serviceAccount.create (eq (include "chaox.migrationServiceAccountName" .) (include "chaox.serviceAccountName" .)) }}
{{- fail "database.migrationJob.serviceAccount.name must differ from serviceAccount.name: the chart creates both" }}
{{- end }}
{{- if and $v.ingress.enabled $v.httpRoute.enabled }}
{{- fail "Enable either ingress or httpRoute, not both" }}
{{- end }}
{{- if and $v.httpRoute.enabled (not (and $v.httpRoute.parentRefs $v.httpRoute.hostnames)) }}
{{- fail "httpRoute.enabled needs httpRoute.parentRefs and httpRoute.hostnames" }}
{{- end }}
{{- end }}

{{/* ---- After an install ---- */}}

{{/* The first part of NOTES.txt. */}}
{{- define "chaox.notes" -}}
{{ .Chart.Name | title }} {{ include "chaox.imageTag" (dict "root" . "image" .Values.backend.image) }} is installed as release "{{ .Release.Name }}" in namespace "{{ .Release.Namespace }}".
{{- if include "chaox.frontendProxies" . }}

No Ingress or HTTPRoute is enabled. To try the app locally:

  kubectl --namespace {{ .Release.Namespace }} port-forward svc/{{ include "chaox.componentName" (list . "frontend") }} 8080:{{ .Values.frontend.service.port }}

then open http://localhost:8080 (the web app passes requests on to the API).
{{- else }}

Open the app at: {{ include "chaox.publicUrl" . }}
{{- end }}

Check the deployment:

  kubectl --namespace {{ .Release.Namespace }} get pods -l app.kubernetes.io/instance={{ .Release.Name }}
  helm test {{ .Release.Name }} --namespace {{ .Release.Namespace }}

{{ with .Values.config.accounts.url }}Accounts: {{ . }}
{{ end }}Sign-in: {{ .Values.config.accounts.issuer }}
Migrations: {{ include "chaox.migrateMode" . }}
{{- if .Values.postgresql.enabled }}

Database: the bundled single-instance PostgreSQL ({{ include "chaox.componentName" (list . "postgresql") }}).
  It is meant for evaluation. For production use an external, backed-up
  database (postgresql.enabled=false, externalDatabase.*).
{{- if not .Values.secrets.existingSecret }}
  Its password is in Secret {{ include "chaox.secretName" . }}, key database-password
  (generated on first install unless secrets.databasePassword is set).
{{- end }}
  Its PersistentVolumeClaim is kept on uninstall; delete it to remove the data.
{{- else if .Values.externalDatabase.existingSecret }}

Database password: key "{{ .Values.externalDatabase.passwordKey | default "database-password" }}" of the existing Secret
"{{ .Values.externalDatabase.existingSecret }}", which has to exist before installing.
{{- end }}
{{- with .Values.secrets.existingSecret }}

Secrets: read from the existing Secret "{{ . }}", which the chart can't check. With these settings it needs:
{{- if or $.Values.postgresql.enabled (not $.Values.externalDatabase.existingSecret) }}
  - database-password
{{- end }}
{{- range include "chaox.secretKeys" $ | fromYamlArray }}
{{- if .needed }}
  - {{ .key }}
{{- end }}
{{- end }}
A missing key leaves pods in CreateContainerConfigError (see `kubectl describe pod`).
{{- end }}
{{- if and .Values.networkPolicy.enabled (not .Values.networkPolicy.allowExternalEgress) }}

Network policies: the server reaches only DNS{{ if .Values.postgresql.enabled }}, the bundled database{{ end }} and what
networkPolicy.extraEgress allows. Add {{ with .Values.config.accounts.url }}Accounts, {{ end }}your sign-in{{ if not .Values.postgresql.enabled }}, your database{{ end }} and every service that the settings
name, or set networkPolicy.allowExternalEgress=true.
{{- end }}

An access token names the person's workspaces and can reach about 12 KB: every proxy in front of the app has to accept request
headers that large (with ingress-nginx: large-client-header-buffers).
{{- end }}
