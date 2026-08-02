{{/*
Expand the name of the chart.
*/}}
{{- define "skynet.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "skynet.fullname" -}}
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

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "skynet.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "skynet.labels" -}}
helm.sh/chart: {{ include "skynet.chart" . }}
{{ include "skynet.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "skynet.selectorLabels" -}}
app.kubernetes.io/name: {{ include "skynet.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Component labels: merge common labels with a component name.
*/}}
{{- define "skynet.componentLabels" -}}
{{ include "skynet.labels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "skynet.componentSelectorLabels" -}}
{{ include "skynet.selectorLabels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/*
Create the name of the service account to use.
*/}}
{{- define "skynet.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "skynet.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Name of the Secret holding credentials.
*/}}
{{- define "skynet.secretName" -}}
{{- if .Values.secrets.existingSecret }}
{{- .Values.secrets.existingSecret }}
{{- else }}
{{- printf "%s-secrets" (include "skynet.fullname" .) }}
{{- end }}
{{- end }}

{{/*
Image tag helper: falls back to the chart appVersion.
*/}}
{{- define "skynet.imageTag" -}}
{{- default .Chart.AppVersion .tag }}
{{- end }}

{{/*
DATABASE_URL for application components.
*/}}
{{- define "skynet.databaseUrl" -}}
{{- if .Values.postgresql.enabled }}
{{- printf "postgresql://%s:$(DB_PASSWORD)@%s-postgres:5432/%s" .Values.postgresql.auth.username (include "skynet.fullname" .) .Values.postgresql.auth.database }}
{{- else }}
{{- required "externalDatabase.url is required when postgresql.enabled=false" .Values.externalDatabase.url }}
{{- end }}
{{- end }}

{{/*
REDIS_URL for application components.
*/}}
{{- define "skynet.redisUrl" -}}
{{- if .Values.redis.enabled }}
{{- printf "redis://:$(REDIS_PASSWORD)@%s-redis:6379" (include "skynet.fullname" .) }}
{{- else }}
{{- required "externalRedis.url is required when redis.enabled=false" .Values.externalRedis.url }}
{{- end }}
{{- end }}

{{/*
Validate that required secrets are provided when not using an existing Secret.
*/}}
{{- define "skynet.validateSecrets" -}}
{{- if not .Values.secrets.existingSecret }}
{{- required "secrets.dbPassword is required (or set secrets.existingSecret)" .Values.secrets.dbPassword }}
{{- required "secrets.redisPassword is required (or set secrets.existingSecret)" .Values.secrets.redisPassword }}
{{- required "secrets.apiKeys is required (or set secrets.existingSecret)" .Values.secrets.apiKeys }}
{{- if and .Values.agent.enabled .Values.agent.xdcNode.enabled }}
{{- required "secrets.agentEthstatsSecret is required when agent.xdcNode.enabled=true (or set secrets.existingSecret)" .Values.secrets.agentEthstatsSecret }}
{{- end }}
{{- end }}
{{- end }}
