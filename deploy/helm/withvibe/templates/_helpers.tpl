{{- define "withvibe.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "withvibe.labels" -}}
app.kubernetes.io/name: withvibe
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "withvibe.selectorLabels" -}}
app.kubernetes.io/name: withvibe
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "withvibe.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "withvibe.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "withvibe.databaseUrl" -}}
{{- if .Values.database.existingSecret -}}
{{- else -}}
postgresql://{{ .Values.database.user }}:{{ .Values.database.password }}@{{ .Values.database.host }}:{{ .Values.database.port }}/{{ .Values.database.name }}
{{- end -}}
{{- end -}}
