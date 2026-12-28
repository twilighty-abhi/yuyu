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
