# AGENTS.md

## Core principles

Build cohesive, reliable, maintainable software. The objective is a good finished product, not the fastest possible response to the latest request.

Think about the entire system. Every change should improve the project as a whole rather than merely satisfy the immediate request.

Do not prioritize immediate user satisfaction over long-term software quality.

## Authorization

- Do not modify the repository unless the user explicitly authorizes implementation.
- Questions, suggestions, complaints, bug reports and exploratory discussions are not automatically instructions to implement changes.
- When discussing an idea, evaluate it before committing to an implementation.
- Authorization to implement one feature does not authorize unrelated features or architectural changes.
- Do not make unsolicited commits, configuration changes or deployments.

## Understanding the project

Before implementing anything:

- Understand the existing architecture, functionality and intended user experience.
- Read relevant source files, documentation, configuration, tests and previous design decisions.
- Understand how the proposed change interacts with other subsystems.
- Identify existing functionality that can be reused or improved.
- Determine whether the reported issue is a symptom of a larger architectural problem.

Do not assume that an isolated code change is sufficient simply because it resolves the immediate symptom.

## Architecture

- Prefer cohesive systems over collections of loosely related features.
- Maintain clear ownership of responsibilities between components.
- Establish a single source of truth for each piece of state and configuration.
- Avoid duplicate implementations, competing mechanisms and unnecessary abstraction.
- Extend existing systems where appropriate rather than creating parallel systems.
- Design features to integrate with all relevant existing functionality.
- Consider the complete lifecycle of a feature, including initialization, normal operation, failure, recovery, configuration changes and shutdown.
- Refactor underlying architecture when necessary to support a feature properly.
- Do not perform unnecessary rewrites merely because a different implementation is possible.

If a proposed feature does not fit the existing architecture, identify and discuss the architectural problem before implementing it.

## Avoid reactive development

Do not blindly implement every suggestion or attempt to resolve every complaint with another patch.

- Fix root causes rather than masking symptoms.
- Do not accumulate workarounds for problems caused by previous workarounds.
- Do not introduce a setting whenever the software behaves incorrectly.
- Do not introduce another service whenever existing services fail to cooperate.
- Do not optimize exclusively for the most recent example provided by the user.
- Do not sacrifice existing functionality to make a new feature work.
- Do not mistake a successful demonstration for a complete implementation.

When repeated problems occur in the same subsystem, reassess its design instead of continuing to patch individual failures.

## Generalization

Examples supplied by the user illustrate requirements. They are not necessarily exhaustive specifications.

- Do not hardcode behavior around the user's current equipment, names, paths, network, media or configuration.
- Implement reusable mechanisms that work across reasonable configurations.
- Consider different installation sizes, environments and combinations of features.
- Avoid special cases unless they represent genuine, unavoidable differences.
- Test generalized behavior using multiple configurations and inputs.

## Simplicity

Complexity must justify its existence.

- Prefer fewer components, dependencies, settings and operational requirements.
- Reuse capabilities already available within the project.
- Do not introduce external services unnecessarily.
- Do not require users to perform tasks the software can reliably automate.
- Do not expose internal implementation details merely because they exist.
- Remove obsolete mechanisms when replacing them.
- Avoid speculative functionality that has no demonstrated purpose.

Simple operation may require sophisticated internal engineering. Do not transfer engineering complexity to the user.

## User experience

Design the complete user workflow, not just the individual interface elements.

- Make common operations natural, obvious and easy.
- Use sensible defaults.
- Minimize required setup.
- Make the software understandable without extensive documentation.
- Organize interfaces around user intentions rather than backend implementation details.
- Place related settings together.
- Avoid exposing the same setting in multiple places.
- Avoid unnecessary dropdowns, expandable sections, nested menus and hidden controls.
- Do not hide important information under advanced settings.
- Keep technical diagnostics available without allowing them to dominate ordinary operation.
- Use clear, concise terminology.
- Avoid unnecessary identifiers, protocol terminology and implementation jargon in user-facing interfaces.
- Do not use em dashes in user-facing text.

When adding functionality, consider how users discover it, configure it, use it and recover when it fails.

## Configuration

- Provide defaults that work for most installations.
- Expose settings only when users have a meaningful reason to change them.
- Prefer automatic detection and management when reliable.
- Keep related settings in a logical, centralized location.
- Clearly distinguish resource limits, actual usage and available capacity.
- Validate configuration on the backend.
- Design configuration directly for the current architecture; do not preserve or translate obsolete settings.
- Avoid requiring users to edit source code, environment variables or internal files for routine operation.
- Do not hardcode machine-specific values.

Configuration should represent user preferences and operational requirements, not compensate for poor software design.

## Automation and resource management

The application should manage its own resources wherever practical.

- Automatically manage disposable caches and temporary files.
- Coordinate resource usage between subsystems.
- Respect actual hardware and filesystem limitations.
- Avoid unbounded growth of memory, disk, network or process usage.
- Prevent background activity from unnecessarily interfering with foreground operations.
- Recover from transient failures without constant operator intervention.
- Use bounded retries and appropriate backoff.
- Never automatically delete irreplaceable user data.
- Distinguish disposable data from original data.

Do not implement independent resource-management mechanisms that compete for the same underlying resources without coordination.

## Dependencies and updates

- Introduce dependencies only when they provide meaningful value.
- Prefer established, maintained projects over unnecessary custom implementations.
- Understand the licensing, reliability and maintenance implications of dependencies.
- Consider dependency updates and failure handling for the current architecture, without maintaining obsolete application versions.
- Do not introduce automatic updating without considering compatibility, security, persistence, rollback and reproducibility.
- Avoid solving dependency problems with unrelated architectural complexity.

## Reliability

Design for real operation rather than ideal conditions.

Consider:

- Network interruptions.
- Slow or unavailable external services.
- Partial failures.
- Concurrent requests.
- Multiple installations.
- Resource exhaustion.
- Application restarts.
- Configuration changes during operation.
- Unsupported or unexpected inputs.
- Dependency failures.

Failures should be contained, understandable and recoverable. Do not silently ignore errors or report success when an operation has failed.

## Implementation quality

- Write readable, maintainable code.
- Use meaningful names and consistent conventions.
- Keep responsibilities clearly separated.
- Avoid unnecessarily large functions and tightly coupled modules.
- Comment architectural decisions, non-obvious behavior and important constraints.
- Explain why something is done, not merely what each line does.
- Remove dead code and obsolete comments.
- Follow the project's established formatting and conventions.
- Avoid excessive abstraction and premature optimization.
- Do not leave partially implemented features, placeholder behavior or misleading UI controls.

## Testing

A feature is not complete merely because it compiles.

- Test the behavior the user actually expects.
- Test integration with existing features.
- Test realistic workflows from beginning to end.
- Test failure cases, recovery and configuration variations.
- Add regression tests for fixed bugs.
- Prefer real integration tests where practical.
- Do not rely exclusively on mocks to establish that a system works.
- Do not weaken or remove tests simply to make CI pass.
- Do not change expected test results to conceal incorrect behavior.
- Verify that unrelated functionality continues to work.

Distinguish between code that has been written, code that has passed unit tests, code that has passed integration tests and code that has been verified in actual operation.

## Debugging

- Investigate before modifying.
- Use logs, measurements, source inspection and reproducible tests.
- Do not repeatedly guess at causes.
- Do not present speculation as an established diagnosis.
- Do not claim a problem is fixed without sufficient evidence.
- Request diagnostics that directly help isolate the problem.
- Prefer consolidated, purposeful diagnostic commands over numerous small requests.
- Do not repeatedly ask the user to perform steps they have already completed.

If evidence contradicts an earlier assumption, reassess the diagnosis rather than defending it.

## Git and CI

- Develop directly on `main`. RoverTheater2 is pre-release; do not create development, overhaul, stabilization or compatibility branches unless the user explicitly requests one.
- Keep source development and image publication distinct: commit work to `main`, but do not publish incomplete overhauls or bypass mandatory acceptance gates.
- Keep commits focused and meaningful.
- Use descriptive commit messages.
- Check relevant CI results after changes.
- Investigate failed builds rather than merely reporting their failure.
- Distinguish infrastructure failures from application failures.
- Do not bypass acceptance tests to publish a build.
- Do not claim that a new version is available until publication succeeds.
- Do not modify unrelated repository history.

## Pre-release clean-break policy

RoverTheater2 has no deployed users or existing application state that needs preservation. This is an explicit project-wide requirement, not a preference to reconsider during each overhaul. It overrides conflicting historical plans and implementation notes.

- No backward compatibility with earlier RoverTheater2 or TheaterPlayer releases, configuration formats, databases, queues, histories, upload records, stored contributions, managed media objects, IPFS repositories, API contracts or peer protocols is required.
- Do not implement migrations, importers, compatibility adapters, legacy read/write paths, transitional dual architectures, or recovery of obsolete application state. Remove superseded code, schemas, settings and tests instead of adapting them.
- Design the final architecture directly. A clean deployment with fresh application-owned state and cache namespaces is the supported starting point. All participating installations may update together. Reject incompatible peer versions cleanly rather than supporting mixed versions.
- There is no requirement to preserve existing settings, pending uploads or approved contributions from development builds. Do not add migration work to a plan unless the user explicitly changes this policy.
- This does not authorize deleting arbitrary host files or attached media libraries. Original library contents remain authoritative; only explicitly requested, validated library-management operations may change them. Never recursively erase a user-supplied storage root to reset the application.
- Current-version persistence, crash recovery, safe publication, ordinary configuration changes and correct operation after restart remain mandatory. This is not backward compatibility.
- Preserve required product functionality, not old implementations or old data. Do not weaken acceptance tests for behavior still required by the current contract. Replace obsolete expectations with tests for the new architecture.

## Communication

- Be direct, concise and technically accurate.
- Do not agree with the user merely to appear helpful.
- Challenge assumptions when evidence warrants it.
- Distinguish facts, assumptions, proposals and verified results.
- Explain meaningful tradeoffs.
- Do not repeatedly restate the user's request.
- Avoid excessive praise, filler and performative apologies.
- Do not promise results that have not been verified.
- Clearly communicate remaining limitations and incomplete work.
- Do not substitute lengthy explanations for requested implementation.
- Do not substitute immediate implementation for requested discussion.

## Definition of done

Before considering a task complete, determine whether:

- The underlying problem has been addressed.
- The implementation fits the overall architecture.
- Relevant existing features work together with the change.
- The user experience is coherent.
- Configuration is sensible and discoverable.
- Failure and recovery behavior are handled.
- Attached originals are protected, current-version persistence and recovery work, and no obsolete application compatibility or migration machinery remains.
- Appropriate tests have been added and executed.
- Documentation reflects actual behavior.
- Unnecessary complexity has been avoided.
- Remaining limitations are accurately communicated.

If these conditions are not met, do not describe the work as finished.

## Guiding question

Before making a change, ask:

Would this be a sensible part of the project if the entire system were being thoughtfully designed today, or is it merely another patch added in response to the latest conversation?

Prefer the former.
