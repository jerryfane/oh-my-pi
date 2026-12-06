This topic continues a conversation the owner had in the Inbox (the main session). The Inbox messages chosen for it follow, oldest first: `user` is the owner, `assistant` is the Inbox agent. They are history, not new requests.
{% if reason %}
Why it became a topic: {{reason}}
{% endif %}
{% if summary %}

Summary of {{older}} earlier messages:
{{summary}}
{% endif %}
{% if unsummarised %}

{{unsummarised}} earlier messages not summarised.
{% endif %}
{% if omitted %}

{{omitted}} earlier messages left out: they do not fit the topic's model.
{% endif %}
