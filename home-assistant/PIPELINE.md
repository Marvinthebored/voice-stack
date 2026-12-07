# HA Assist integration

Add ESPHome for the Puck and add Wyoming STT and TTS at the voice server host and ports. In Settings → Voice assistants, create a pipeline using the chosen conversation agent, English STT, and the stock voice configured by the TTS bridge. Assign it to the ESPHome device. Expose only the HA entities that the owner wants controlled.

For streaming, copy the custom component to the HA config custom_components directory and add a top-level section named stream_first_sentence in configuration.yaml. Restart and check the logs for probe-patch success. The patch affects all HA Assist pipelines, including continuation ownership; test in a disposable HA instance before sharing it with other satellites. Removing the component and its config and restarting restores stock HA behavior.

Optional: copy custom_sentences/en and merge the example intent responses. The source-specific mute sentence is intentionally not wired to a device entity. Either implement a local, source-scoped handler or omit that sentence file. End/ignore markers are shared between the firmware header, the TTS marker JSON, and the conversation prompt. Preserve their literal spelling and keep them out of spoken audio.

Do not copy another HA instance's .storage files. Integration and pipeline IDs are generated on your own instance.

For voice switching, select House as the pipeline TTS voice, merge the voice-switch package, and populate its two HA secrets. Keep the adapter on loopback unless HA is remote; otherwise restrict reachability and protect the control request in transit. The token protects voice switching, not speech synthesis.
