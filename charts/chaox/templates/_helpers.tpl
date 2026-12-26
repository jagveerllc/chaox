{{/* What is Chaox's own in the shared templates (_common.tpl), its object storage and where its runs are. */}}

{{- define "chaox.own.secretKeys" -}}
- { key: callback-shared-secret, setting: CallbackAuth__SharedSecret, needed: true, generated: 48 }
{{- if include "chaox.storage.isS3" . }}
{{- $minio := .Values.minio.enabled }}
- { key: s3-access-key, setting: Storage__S3__AccessKey, needed: {{ $minio }}{{ if $minio }}, generated: 20{{ end }} }
- { key: s3-secret-key, setting: Storage__S3__SecretKey, needed: {{ $minio }}{{ if $minio }}, generated: 40{{ end }} }
{{- end }}
{{- end }}

{{- define "chaox.own.env" -}}
{{- $root := .root }}
{{- $v := $root.Values }}
{{- $st := $v.config.storage }}
{{- $s3 := include "chaox.storage.isS3" $root }}
{{- include "chaox.setting" (dict "name" "App__PlayerOrigin" "value" (include "chaox.playerOrigin" $root)) }}
{{- include "chaox.setting" (dict "name" "Storage" "value" (dict "Provider" $st.provider "Bucket" $st.bucket)) }}
{{- if $s3 }}
{{- include "chaox.setting" (dict "name" "Storage__S3" "value" (dict
  "Endpoint" (include "chaox.storage.s3Endpoint" $root) "Region" $st.s3.region "ForcePathStyle" $st.s3.forcePathStyle)) }}
{{- end }}
{{- $runner := $v.cloudrunner }}
{{- if $runner.enabled }}
- name: CloudRunner__BaseUrl
  value: {{ include "chaox.serviceUrl" (list $root "cloudrunner" $runner.service.port) | quote }}
{{- /* A check waits for its pod to start (startAllowanceSeconds, at least checks.timeoutSeconds), then for its result. */}}
{{- $checkSeconds := $runner.checks.timeoutSeconds | int }}
- name: CloudRunner__CheckTimeoutSeconds
  value: {{ add (max ($runner.jobs.startAllowanceSeconds | int) $checkSeconds) $checkSeconds 30 | quote }}
{{- /* What the cloudrunner gives a run is what the API offers. */}}
{{- $jobs := $runner.jobs }}
{{- $batch := $jobs.limits.batch }}
{{- include "chaox.setting" (dict "name" "Runs__Quick" "value" $jobs.limits.quick) }}
{{- include "chaox.setting" (dict "name" "Runs__Batch" "value" (dict "MaxTimeLimitSeconds" $batch.timeLimitSeconds
  "MaxMemoryMb" $batch.memoryMb "MaxCpuMillicores" $batch.cpuMillicores)) }}
{{- include "chaox.setting" (dict "name" "Data" "value" (dict "MaxFiles" $jobs.maxDataFiles "MaxTotalBytes" $jobs.maxDataBytes)) }}
{{- end }}
{{- end }}

{{- define "chaox.own.settings" -}}
{{- end }}

{{- define "chaox.own.frontendEnv" -}}
{{- /* Where nginx asks for the heads of public pages, robots.txt and the sitemap. */}}
- name: PAGE_HEAD_UPSTREAM
  value: {{ include "chaox.backendUrl" . | quote }}
{{- /* Who may frame the embed page (/embed/). Empty means only the app. */}}
- name: CSP_EMBED_FRAME_ANCESTORS
  value: {{ .Values.frontend.csp.embedFrameAncestors | default list | uniq | join " " | quote }}
- name: PLAYER_ORIGIN
  value: {{ include "chaox.playerOrigin" . | quote }}
{{- end }}

{{- define "chaox.own.routes" -}}
{{- end }}

{{/* The player page's own host (config.playerOrigin): the web app serves only /player/ there. */}}
{{- define "chaox.own.hosts" -}}
{{- with include "chaox.playerOrigin" . }}
{{- list (dict "name" "player" "host" (urlParse .).hostname "path" "/player" "service" "frontend"
  "port" $.Values.frontend.service.port) | toYaml }}
{{- end }}
{{- end }}

{{/* config.playerOrigin without a trailing slash; empty when unset. */}}
{{- define "chaox.playerOrigin" -}}
{{- .Values.config.playerOrigin | default "" | trimSuffix "/" }}
{{- end }}

{{- define "chaox.runNamespace" -}}
{{- .Values.cloudrunner.jobs.namespace | default .Release.Namespace }}
{{- end }}

{{/* ---- Object storage ---- */}}

{{- define "chaox.storage.isS3" -}}
{{- if eq .Values.config.storage.provider "s3" }}true{{ end }}
{{- end }}

{{/* S3 endpoint the pods use (the bundled MinIO's FQDN, so Jobs in other namespaces reach it too). */}}
{{- define "chaox.storage.s3Endpoint" -}}
{{- if .Values.minio.enabled }}
{{- include "chaox.serviceUrl" (list . "minio" .Values.minio.service.port) }}
{{- else }}
{{- .Values.config.storage.s3.endpoint | trimSuffix "/" }}
{{- end }}
{{- end }}

{{/* TCP port of the external object store (not the bundled MinIO). */}}
{{- define "chaox.storage.port" -}}
{{- $endpoint := .Values.config.storage.s3.endpoint }}
{{- if and (include "chaox.storage.isS3" .) $endpoint }}
{{- $url := urlParse $endpoint }}
{{- $hostPort := splitList ":" $url.host }}
{{- if gt (len $hostPort) 1 }}
{{- last $hostPort }}
{{- else }}
{{- ternary "443" "80" (eq $url.scheme "https") }}
{{- end }}
{{- else }}
{{- "443" }}
{{- end }}
{{- end }}

{{/*
STORAGE_* and S3_* for the cloudrunner and the Job that makes the bucket. The S3
keys come from the release Secret; they are optional unless the bundled MinIO
provides them.
*/}}
{{- define "chaox.storage.env" -}}
{{- $root := . }}
{{- $st := .Values.config.storage }}
- name: STORAGE_PROVIDER
  value: {{ $st.provider | quote }}
- name: STORAGE_BUCKET
  value: {{ $st.bucket | quote }}
{{- if include "chaox.storage.isS3" . }}
{{- with include "chaox.storage.s3Endpoint" . }}
- name: S3_ENDPOINT
  value: {{ . | quote }}
{{- end }}
- name: S3_REGION
  value: {{ $st.s3.region | quote }}
- name: S3_FORCE_PATH_STYLE
  value: {{ $st.s3.forcePathStyle | quote }}
- name: S3_ACCESS_KEY_ID
  {{- include "chaox.secretKeyRef" (dict "name" (include "chaox.secretName" $root) "key" "s3-access-key" "optional" (not .Values.minio.enabled)) | nindent 2 }}
- name: S3_SECRET_ACCESS_KEY
  {{- include "chaox.secretKeyRef" (dict "name" (include "chaox.secretName" $root) "key" "s3-secret-key" "optional" (not .Values.minio.enabled)) | nindent 2 }}
{{- end }}
{{- end }}
