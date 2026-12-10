# Protocol

The shared contracts every track builds against, with a fake of each side for tests:

- The host protocol between the control plane and a host agent
- The agent event schema for one turn's events
- The project record, and how husks ask the control plane for model and GitHub tokens

Owned by the **contracts** track (`track:contracts`). Only issues the orchestrator owns change this package, and such a change updates every affected track in the same pull request. Other tracks never edit it on their own.
