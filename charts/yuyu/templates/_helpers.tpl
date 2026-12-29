{{- define "yuyu.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "yuyu.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name (include "yuyu.name" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "yuyu.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "yuyu.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "yuyu.selectorLabels" -}}
app.kubernetes.io/name: {{ include "yuyu.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Labels of the migration Job's pod. They must not match yuyu.selectorLabels:
the Deployment, the Service, the PodDisruptionBudget and the NetworkPolicy
select application pods with those, and the Job's pod is not one of them.
*/}}
{{- define "yuyu.migrationSelectorLabels" -}}
app.kubernetes.io/name: {{ printf "%s-migrate" (include "yuyu.name" .) | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: migration
{{- end }}

{{/*
ServiceAccount of the migration Job. The chart's own account for the
application is created after the pre-install hooks, so the Job has its own,
created as a hook just before it.
*/}}
{{- define "yuyu.migrationServiceAccountName" -}}
{{- if .Values.migration.serviceAccount.create }}
{{- default (printf "%s-migrate" (include "yuyu.fullname" .) | trunc 63 | trimSuffix "-") .Values.migration.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.migration.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "yuyu.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "yuyu.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Image reference. Call with (dict "image" .Values.image "appVersion" .Chart.AppVersion).
A digest wins over the tag, so a release can name exactly the image that was tested.
*/}}
{{- define "yuyu.image" -}}
{{- if .image.digest }}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" .image.digest) }}
{{- fail (printf "image digest %q must look like sha256:<64 hex characters>" .image.digest) }}
{{- end }}
{{- printf "%s@%s" .image.repository .image.digest }}
{{- else }}
{{- printf "%s:%s" .image.repository (default .appVersion .image.tag) }}
{{- end }}
{{- end }}

{{/*
Database CA certificate (database.caSecret), mounted read-only at
/etc/yuyu/db-ca/ca.pem in the application pods and the migration Job, so that
DATABASE_URL can use ...&sslaccept=strict&sslcert=/etc/yuyu/db-ca/ca.pem.
Both render nothing when database.caSecret.name is empty.
*/}}
{{- define "yuyu.databaseCaMount" -}}
{{- if .Values.database.caSecret.name -}}
- name: database-ca
  mountPath: /etc/yuyu/db-ca
  readOnly: true
{{- end }}
{{- end }}

{{- define "yuyu.databaseCaVolume" -}}
{{- if .Values.database.caSecret.name -}}
- name: database-ca
  secret:
    secretName: {{ .Values.database.caSecret.name }}
    defaultMode: 0444
    items:
      - key: {{ default "ca.pem" .Values.database.caSecret.key }}
        path: ca.pem
{{- end }}
{{- end }}

{{/*
NetworkPolicy egress rule for DNS. Renders nothing when
networkPolicy.egress.allowDns is false.
*/}}
{{- define "yuyu.networkPolicyDnsRule" -}}
{{- $egress := .Values.networkPolicy.egress | default dict -}}
{{- if $egress.allowDns -}}
- ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53
  {{- with $egress.dnsTo }}
  to:
    {{- toYaml . | nindent 4 }}
  {{- end }}
{{- end }}
{{- end }}

{{/*
NetworkPolicy egress rule for PostgreSQL and Redis. Call with
(dict "backing" .Values.networkPolicy.egress.backingServices "ports" <list>).
Without `to` (backingServices.allowAnyDestination=true) the ports are open to
any address. Renders nothing when the port list is empty.
*/}}
{{- define "yuyu.networkPolicyBackingRule" -}}
{{- if .ports -}}
- ports:
    {{- range .ports }}
    - protocol: TCP
      port: {{ . }}
    {{- end }}
  {{- with .backing.to }}
  to:
    {{- toYaml . | nindent 4 }}
  {{- end }}
{{- end }}
{{- end }}

{{/*
Fails unless a NetworkPolicy switch is a real boolean (or unset). A quoted
"false" or "no" is a non-empty string, which a template condition reads as
true. Call with (dict "name" "<values path>" "value" <value>).
*/}}
{{- define "yuyu.networkPolicyBool" -}}
{{- if not (or (kindIs "bool" .value) (kindIs "invalid" .value)) }}
{{- fail (printf "%s must be true or false (a YAML boolean, not the string %q)" .name (toString .value)) }}
{{- end }}
{{- end }}

{{/*
Fails unless a NetworkPolicy peer list is a list of maps that each set at least
one of podSelector, namespaceSelector or ipBlock to a non-null value. An unset
or null list passes (the callers decide whether empty is allowed). Call with
(dict "name" "<values path>" "value" <value>).
*/}}
{{- define "yuyu.networkPolicyPeers" -}}
{{- $name := .name -}}
{{- if not (kindIs "invalid" .value) }}
{{- if not (kindIs "slice" .value) }}
{{- fail (printf "%s must be a list of NetworkPolicyPeer entries" $name) }}
{{- end }}
{{- range $index, $peer := .value }}
{{- if not (kindIs "map" $peer) }}
{{- fail (printf "%s[%d] must be a NetworkPolicyPeer (a map with podSelector, namespaceSelector or ipBlock)" $name $index) }}
{{- end }}
{{- $set := 0 }}
{{- range $key := list "podSelector" "namespaceSelector" "ipBlock" }}
{{- if and (hasKey $peer $key) (not (kindIs "invalid" (get $peer $key))) }}
{{- $set = add1 $set }}
{{- end }}
{{- end }}
{{- if not $set }}
{{- fail (printf "%s[%d] sets none of podSelector, namespaceSelector or ipBlock" $name $index) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Checks every networkPolicy switch and peer list. Included by
networkpolicy.yaml before anything is rendered, whether or not the policy is
enabled, so that a mistyped switch never passes silently.
*/}}
{{- define "yuyu.networkPolicyValidate" -}}
{{- $np := .Values.networkPolicy | default dict }}
{{- $ingress := $np.ingress | default dict }}
{{- $egress := $np.egress | default dict }}
{{- $backing := $egress.backingServices | default dict }}
{{- $public := $egress.public | default dict }}
{{- include "yuyu.networkPolicyBool" (dict "name" "networkPolicy.enabled" "value" $np.enabled) }}
{{- include "yuyu.networkPolicyBool" (dict "name" "networkPolicy.ingress.allowAllSources" "value" $ingress.allowAllSources) }}
{{- include "yuyu.networkPolicyBool" (dict "name" "networkPolicy.egress.allowDns" "value" $egress.allowDns) }}
{{- include "yuyu.networkPolicyBool" (dict "name" "networkPolicy.egress.backingServices.allowAnyDestination" "value" $backing.allowAnyDestination) }}
{{- include "yuyu.networkPolicyBool" (dict "name" "networkPolicy.egress.public.enabled" "value" $public.enabled) }}
{{- include "yuyu.networkPolicyBool" (dict "name" "migration.enabled" "value" .Values.migration.enabled) }}
{{- include "yuyu.networkPolicyPeers" (dict "name" "networkPolicy.ingress.from" "value" $ingress.from) }}
{{- include "yuyu.networkPolicyPeers" (dict "name" "networkPolicy.egress.backingServices.to" "value" $backing.to) }}
{{- include "yuyu.networkPolicyPeers" (dict "name" "networkPolicy.egress.dnsTo" "value" $egress.dnsTo) }}
{{- end }}
