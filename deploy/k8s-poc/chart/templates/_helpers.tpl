{{- define "withvibe-poc.fullname" -}}
withvibe-poc
{{- end -}}

{{- define "withvibe-poc.labels" -}}
app.kubernetes.io/name: withvibe-poc
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "withvibe-poc.selectorLabels" -}}
app.kubernetes.io/name: withvibe-poc
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Build the full image reference: registry/image:tag */}}
{{- define "withvibe-poc.image" -}}
{{- $reg := .root.Values.image.registry -}}
{{- if $reg -}}
{{ $reg }}/{{ .img }}:{{ .tag }}
{{- else -}}
{{ .img }}:{{ .tag }}
{{- end -}}
{{- end -}}

{{/* DATABASE_URL: external or in-pod postgres */}}
{{- define "withvibe-poc.databaseUrl" -}}
{{- if .Values.externalDatabaseUrl -}}
{{ .Values.externalDatabaseUrl }}
{{- else -}}
postgresql://{{ .Values.config.postgresUser }}:$(POSTGRES_PASSWORD)@localhost:5432/{{ .Values.config.postgresDb }}
{{- end -}}
{{- end -}}
