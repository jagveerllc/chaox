#!/usr/bin/env bash
# What Chaox's chart must do: the checks that every app has (checks.sh), then its own.
# shellcheck source=charts/chaox/ci/checks.sh
. "$(dirname "${BASH_SOURCE[0]}")/checks.sh"

runs=$(render -f "$ci/ingress-values.yaml" -f "$ci/runs-values.yaml")
mesh=$(render --set cloudrunner.meshMtls=true)
expect_refused "server runs require a sandbox" "runtimeClassName" --set-string cloudrunner.jobs.runtimeClassName=
expect_has "the default uses gVisor" "$mesh" JOB_RUNTIME_CLASS_NAME gvisor
trusted=$(render --set-string cloudrunner.jobs.runtimeClassName= --set cloudrunner.jobs.allowUnsandboxed=true)
expect_lacks "trusted development may opt out explicitly" "$trusted" JOB_RUNTIME_CLASS_NAME
expect_lacks "no mesh dependency by default" "$runs" "kind: PeerAuthentication" "kind: AuthorizationPolicy" "kind: DestinationRule"
expect_has "mesh encrypts both directions" "$mesh" "mode: STRICT" "mode: ISTIO_MUTUAL" "t-chaox-backend.ns.svc." "t-chaox-cloudrunner.ns.svc."
expect_has "only the other service may call each internal endpoint" "$mesh" "ns/t-chaox-cloudrunner" "ns/t-chaox" "/api/runs/{*}/callback" "/api/runs/{*}/llm"
gcs=$(render -f "$ci/hosted-values.yaml" -f "$ci/gcs-values.yaml")
s3=$(render -f "$ci/external-s3-values.yaml")
backend=$(doc Deployment t-chaox-backend <<<"$runs")
runner=$(doc Deployment t-chaox-cloudrunner <<<"$runs")
# has_all DESCRIPTION TEXT NAME VALUE...
has_all() {
  local description=$1 text=$2 missing=""
  shift 2
  while (($#)); do
    [[ $(grep -A1 -- "- name: $1$" <<<"$text") == *"value: \"$2\""* ]] || missing+=" $1=$2"
    shift 2
  done
  expect_same "$description" "" "$missing"
}

echo "# The assistant, and model calls from runs"

has_all "the assistant's limits reach the API" "$backend" Ai__BaseUrl https://llm-gateway.example.org/anthropic Ai__Agent__MaxModelCalls 8 \
  Ai__Agent__MaxRunSteps 500 Ai__Agent__TimeBudgetSeconds 240 Ai__Agent__MaxToolCalls 16 Ai__Agent__MaxSweepRuns 20
has_all "runs may call a model of their own" "$backend" Ai__Llm__Enabled true Ai__Llm__Model claude-small-example Ai__Llm__MaxCallsPerRun 500 Ai__Llm__MaxConcurrency 8
has_all "...only if you say so" "$api" Ai__Llm__Enabled false
expect_has "a batch of 64 prompts may take 270 seconds" "$(setting Ai__Llm__TimeoutSeconds --set config.ai.llm.timeoutSeconds=67)" 'value: "67"'
expect_refused "...and no more" "a batch of cx.llm may take 272 seconds" --set config.ai.llm.timeoutSeconds=68
expect_refused "...one prompt at a time neither" "a batch of cx.llm may take 320 seconds" --set config.ai.llm.maxConcurrency=1,config.ai.llm.timeoutSeconds=5
for value in agent.maxRunSteps=0 agent.timeBudgetSeconds=5 agent.maxSweepRuns=0 llm.maxOutputTokensPerCall=20000 llm.timeoutSeconds=300; do
  expect_refused "${value%=*} can't be ${value#*=}" "$(tr . / <<<"/config/ai/${value%=*}")" --set "config.ai.$value"
done
expect_refused "Vertex AI needs the metadata server" "allowMetadataServer" --set config.ai.provider=vertex,config.ai.projectId=p,networkPolicy.enabled=true

echo "# Object storage"

for part in backend cloudrunner; do
  manifest=$(doc Deployment "t-chaox-$part" <<<"$default")
  expect_has "the $part reaches the bundled MinIO by its whole name" "$manifest" 'value: "http://t-chaox-minio.ns.svc.cluster.local:9000"' "key: s3-access-key" "optional: false"
done
# shellcheck disable=SC2016 # Kubernetes expands it.
expect_has "a Job makes the bucket" "$default" 'args: ["mb", "--retry-for", "10m", "s3://$(STORAGE_BUCKET)"]'
expect_has "S3 of your own has its endpoint and keys" "$(doc Deployment t-chaox-backend <<<"$s3")" 'value: "https://s3.example.org"' 'value: "eu-west-1"'
expect_lacks "...or the pods' own identity" "$(rendered --set minio.enabled=false | doc Secret t-chaox)" s3-access-key
has_all "Google Cloud Storage needs a bucket alone" "$(doc Deployment t-chaox-cloudrunner <<<"$gcs")" STORAGE_PROVIDER gcs STORAGE_BUCKET example-recordings
expect_lacks "...no keys" "$(doc Deployment t-chaox-cloudrunner <<<"$gcs")$(doc Deployment t-chaox-backend <<<"$gcs")" S3_ Storage__S3
expect_refused "...and the metadata server, with network policies" "allowMetadataServer" -f "$ci/gcs-values.yaml" --set networkPolicy.allowMetadataServer=false
expect_refused "MinIO is S3" "/config/storage/provider" --set config.storage.provider=gcs
expect_refused "an endpoint has no path" "endpoint" --set minio.enabled=false,config.storage.s3.endpoint=https://s3.example.org/bucket
expect_refused "keys come in pairs" "s3SecretKey" --set minio.enabled=false,secrets.s3AccessKey=only-this
expect_refused "a bucket is required" "bucket" --set config.storage.bucket=

echo "# Server runs"

has_all "the cloudrunner starts Jobs in their namespace, in gVisor" "$runner" EXECUTOR kubernetes JOB_NAMESPACE chaox-runs JOB_RUNTIME_CLASS_NAME gvisor \
  JOB_IMAGE registry.example.org/chaox-runtime:0.1.0 JOB_SERVICE_ACCOUNT t-chaox-run-job
has_all "...with the limits of each kind" "$runner" CHECK_TIME_LIMIT_SECONDS 8 CHECK_CPU_MILLICORES 500 QUICK_TIME_LIMIT_SECONDS 45 \
  BATCH_MEMORY_MB 4096 BATCH_CPU_MILLICORES 2000 CHECK_TIMEOUT_SECONDS 15 MAX_CONCURRENT_CHECKS 6 CHECK_MINUTES_PER_HOUR 20 MAX_DATA_FILES 10 MAX_DATA_BYTES 104857600
has_all "...which are what the API offers" "$backend" Runs__Quick__TimeLimitSeconds 45 Runs__Batch__MaxTimeLimitSeconds 1800 \
  Runs__Batch__MaxMemoryMb 4096 Runs__Batch__MaxCpuMillicores 2000 Data__MaxFiles 10 Data__MaxTotalBytes 104857600
expect_refused "no run takes more than an hour" "timeLimitSeconds" --set cloudrunner.jobs.limits.batch.timeLimitSeconds=3601
expect_has "nothing moves a run to another node" "$(doc PodDisruptionBudget t-chaox-run-jobs <<<"$runs")" "namespace: chaox-runs" \
  "minAvailable: 1000000" "component: run-job"
expect_has "it waits for its runs before it stops" "$(doc Deployment t-chaox-cloudrunner <<<"$default")" "terminationGracePeriodSeconds: 4050" 'value: "4030"' "maxUnavailable: 0"
expect_has "...or as long as you say" "$runner" "terminationGracePeriodSeconds: 600"
has_all "the API waits for a check to start and to answer" "$api" CloudRunner__BaseUrl http://t-chaox-cloudrunner.ns.svc.cluster.local:8080 CloudRunner__CheckTimeoutSeconds 170
expect_has "...and is called back" "$(grep -A3 'name: CALLBACK_BASE_URL' <<<"$runner")" 'value: "http://t-chaox-backend.ns.svc.cluster.local:8080/api"'
expect_has "...with a secret that both have" "$(grep -A5 'name: CALLBACK_SECRET' <<<"$runner")$(grep -A5 'name: CallbackAuth__SharedSecret' <<<"$backend")" "key: callback-shared-secret" "optional: false"
expect_has "run pods call the worker port of the pod that started them" "$runner" "name: POD_IP" "containerPort: 9091"
expect_lacks "...which no Service has" "$(doc Service t-chaox-cloudrunner <<<"$runs")" 9091 "name: worker"
expect_lacks "without server runs there is nothing of them" "$s3" t-chaox-cloudrunner t-chaox-run "kind: Role" CloudRunner__CheckTimeoutSeconds
for value in workerPort=8080 jobs.limits.quick.memoryMb=32 jobs.limits.check.cpuMillicores=10 jobs.maxDataBytes=10737418241 jobs.runtimeClassName=gVisor \
  jobs.serviceAccount.annotations.x=y; do
  key=${value%=*}
  expect_refused "cloudrunner.$key can't be ${value#*=}" "$(awk -F. '{ print ($(NF-1) == "annotations") ? $(NF-1) : $NF }' <<<"$key")" --set "cloudrunner.$value"
done
expect_refused "a second deployment's runs have a namespace of their own" "config.instance.id needs a cloudrunner.jobs.namespace" --set config.instance.id=study
expect_has "their namespace is restricted and has a quota" "$(doc Namespace chaox-runs <<<"$runs")$(doc ResourceQuota t-chaox-run-jobs <<<"$runs")" \
  "pod-security.kubernetes.io/enforce: restricted" "count/jobs.batch"
expect_lacks "...and no Secret of the app" "$(awk 'BEGIN { RS = "---" } /namespace: chaox-runs/' <<<"$runs")" "kind: Secret" "kind: ConfigMap"
job=$(doc ServiceAccount chaox-run-job-staging <<<"$gcs")
expect_has "a run has no token" "$job" "namespace: chaox-runs" "automountServiceAccountToken: false"
expect_lacks "...and no identity" "$job" "annotations"
expect_has "the cloudrunner has its own" "$(doc ServiceAccount chaox-cloudrunner-staging <<<"$gcs")" "example.org/workload-identity: chaox-cloudrunner"
role=$(doc Role t-chaox-cloudrunner-jobs <<<"$gcs")
expect_has "it may manage Jobs there, and see their pods" "$role" "namespace: chaox-runs" 'resources: ["jobs"]' 'verbs: ["create", "get", "list", "watch", "delete"]' \
  'resources: ["pods"]' 'verbs: ["get", "list"]'
expect_lacks "...and nothing else" "$role" pods/log secrets configmaps '"*"'
expect_has "...it alone" "$(doc RoleBinding t-chaox-cloudrunner-jobs <<<"$gcs")" "name: chaox-cloudrunner-staging" "namespace: ns"
expect_refused "two accounts that the chart makes have two names" "give them different names" --set serviceAccount.name=same,cloudrunner.serviceAccount.name=same
expect_has "an install says that runs share the node's kernel" "$(notes --set-string cloudrunner.jobs.runtimeClassName= --set cloudrunner.jobs.allowUnsandboxed=true)" "WARNING: run pods use the node's default"
expect_lacks "...but not with a sandbox" "$(notes -f "$ci/runs-values.yaml")" "WARNING: run pods use"

echo "# Network policies"

for manifests in "$default" "$runs" "$gcs"; do
  policy=$(doc NetworkPolicy t-chaox-run-jobs <<<"$manifests")
  expect_has "a run has a policy, with networkPolicy.enabled or without" "$policy" "component: run-job" "policyTypes: [Ingress, Egress]"
  expect_lacks "...accepts nothing, and reaches no name server, storage, internet or metadata" "$policy" "ingress:" \
    "port: 53" "port: 443" "port: 9000" "0.0.0.0/0" "169.254" "component: minio" "component: backend"
done
expect_has "...only the cloudrunner's worker port, and what you add" "$(doc NetworkPolicy t-chaox-run-jobs <<<"$runs")" "namespace: chaox-runs" \
  "app.kubernetes.io/component: cloudrunner" "kubernetes.io/metadata.name: ns" "port: 9091" "cidr: 10.20.0.5/32" "port: 3128"
expect_has "an install says when it is off" "$(notes --set networkPolicy.runJobs.enabled=false)" "WARNING: networkPolicy.runJobs.enabled is false"
accepts=$(doc NetworkPolicy t-chaox-cloudrunner <<<"$runs" | awk '/^  ingress:/ { on = 1; next } /^  egress:/ { on = 0 } on')
rule() { awk -v n="$1" '/^    - from:/ { i++ } i == n' <<<"$accepts"; }
expect_has "the API alone reaches the cloudrunner's own port" "$(rule 1)" "component: backend" "port: 8080"
expect_lacks "...no run" "$(rule 1)" run-job 9091
expect_has "runs alone reach its worker port" "$(rule 2)" "component: run-job" "kubernetes.io/metadata.name: chaox-runs" "port: 9091"
expect_lacks "...nothing else" "$(rule 2)" "app.kubernetes.io/component" "port: 8080"
expect_same "...and nobody reaches another" "" "$(rule 3)"
expect_has "it reaches the Kubernetes API, storage and the API" "$(doc NetworkPolicy t-chaox-cloudrunner <<<"$runs")" "port: 6443" "port: 9000" "app.kubernetes.io/component: backend"
expect_has "...any address on that port, as an install says" "$(notes -f "$ci/runs-values.yaml")" "networkPolicy.kubeApiServerEgress"
named='networkPolicy.kubeApiServerEgress=[{"to":[{"ipBlock":{"cidr":"10.0.0.2/32"}}],"ports":[{"protocol":"TCP","port":443}]}]'
expect_has "...or the address you name" "$(rendered -f "$ci/runs-values.yaml" --set-json "$named" | doc NetworkPolicy t-chaox-cloudrunner)" "cidr: 10.0.0.2/32"
expect_lacks "...which an install doesn't mention" "$(notes -f "$ci/runs-values.yaml" --set-json "$named")" "kubeApiServerEgress"
expect_has "...and with Google Cloud Storage the metadata server" "$(doc NetworkPolicy t-chaox-cloudrunner <<<"$gcs")" "cidr: 169.254.169.254/32"
expect_lacks "MinIO accepts no run" "$(doc NetworkPolicy t-chaox-minio <<<"$runs")" run-job namespaceSelector

echo "# The player page, embeds and the heads of public pages"

has_all "the player page is on every host" "$web" PLAYER_ORIGIN "" CSP_EMBED_FRAME_ANCESTORS "*" PAGE_HEAD_UPSTREAM http://t-chaox-backend.ns.svc.cluster.local:8080
expect_has "...or on its own" "$(doc Deployment t-chaox-frontend <<<"$runs")$(grep -A1 App__PlayerOrigin <<<"$backend")" 'value: "https://player.example.net"' "name: App__PlayerOrigin"
expect_has "...where an Ingress sends /player to the web app" "$(doc Ingress t-chaox <<<"$runs")" 'host: "player.example.net"' "path: /player"
player=$(rendered -f "$ci/hosted-values.yaml" --set config.playerOrigin=https://player.example.net | doc HTTPRoute t-chaox-player)
expect_has "...and so does a Gateway" "$player" "player.example.net" "value: /player" "name: t-chaox-frontend"
expect_lacks "...and nothing to the API" "$player" t-chaox-backend
expect_refused "it is an origin" "playerOrigin" --set config.playerOrigin=https://player.example.net/player/
expect_refused "...and not the app's" "playerOrigin" --set config.publicUrl=https://a.example.org,config.playerOrigin=https://A.example.org
has_all "the sites that may embed can be named" "$(doc Deployment t-chaox-frontend <<<"$s3")" \
  CSP_EMBED_FRAME_ANCESTORS "'self' https://blog.example.org https://*.example.org:8443/docs/"
for bad in '"https://a.example; script-src *"' '"https://a.example,https://b.example"' "\"'unsafe-inline'\"" '""'; do
  expect_refused "a site can't be $bad" "embedFrameAncestors" --set-json "frontend.csp.embedFrameAncestors=[$bad]"
done

finish
