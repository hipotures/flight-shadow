# Product vision

## Purpose

FlightShadow makes historical air traffic visible as a spatial and temporal phenomenon. The user explores a recorded sky rather than piloting a simulated aircraft. The visual language is inspired by long-exposure photography, fountains, rivers and scientific flow visualization.

The application should support the transition from discrete aircraft observations to collective airspace structures without losing the connection to the underlying data.

## Core interaction

1. Search for an airport by name, ICAO or IATA code.
2. Teleport to a local observation point near the selected airport.
3. Choose an available historical date from a calendar.
4. Inspect the selected time interval, change the interval's position or width, or start replay.
5. Look around, move freely, change scale, pause or select a visible trajectory.
6. Zoom out to follow a selected flight's available observations beyond the original airport region.

Airport selection is a spatial anchor, not a restriction to flights departing from or arriving at that airport. Transit traffic is also relevant.

A full-day view should be available, but a shorter default exposure (proposed: one hour) avoids visual clutter at busy airports. The default may be adjusted after experimentation. Dates and times should be displayed with an explicit timezone; UTC is the canonical storage timeline.

## Independent controls

| Control | Purpose |
| --- | --- |
| Location | Airport or arbitrary geographic point |
| Spatial scale | Local airport, regional airspace, continental or global view |
| Time | Historical playhead or selected interval |
| Exposure | Duration of visible historical trails |
| Playback speed | Rate at which historical time advances |
| Filters | Departures, arrivals, transit, altitude or selected trajectory |

On VR controllers, moving an interval and expanding or contracting its duration should feel continuous. Exact control mappings are deferred until the target headset/browser is verified. Use the selected WebXR stack and the controller interaction precedents in [technology.md](technology.md).

## Visual modes

### Accumulated paths

Display observed paths within an explicit interval. Use altitude, direction, or age to color tracks. Distinguish missing data rather than joining unrelated segments. A full day of paths exposes the geometry of airspace.

### Replay and fading trails

At replay time t, show only observations at or before t within the selected trail lifetime. The proposed initial lifetime is 60 minutes of historical time, independent of playback speed. New segments appear near the moving aircraft marker; older ones gradually fade. Pausing freezes historical time and trail ages.

A simple initial opacity function is:

    age = playhead_time - observation_time
    opacity = max(0, 1 - age / trail_lifetime)^gamma

Use a configurable positive gamma. No future observations may appear in replay. In a static interval view, the entire chosen interval may be displayed.

Departures form outward-growing luminous arcs; arrivals form converging streams. The effect should emerge from actual observations, not synthetic routes. Individual aircraft can be represented as particles or directional markers.

### Flow and density

For larger time windows and spatial scales, individual paths may be replaced by directional particles, stream tubes or density volumes. Example progression:

| Scale | Representation |
| --- | --- |
| Minutes | Individual moving particles and trails |
| Hours | Overlapping streams and airport fountains |
| Days | Directional corridors |
| Months | Volumetric traffic density and flow |

These are illustrative regimes, not fixed thresholds. The actual level of detail should depend on visual density, query cost and device performance. Flow representations describe statistical aircraft movements, not fluid mechanics or CFD.

### Single flight

Selecting a trajectory isolates or highlights its observed route. The user can change perspective and scale, inspect metadata and replay the recorded portion. The system must disclose when a route is partial or spans an unavailable date.

## Visual constraints

- Use [The Mechanics](https://github.com/hipotures/the-mechanics) for the application interface: Sharp Retro-Tech / Structured Technical Minimalism. Adapt its hierarchy and tokens for spatial panels. The abstract 3D scene, path colors and effects remain data-driven artistic decisions, with VRiemann as the primary technical reference.
- Airport positions and optional runway lines provide minimal geographic context.
- Avoid photorealistic aircraft, terminals, detailed scenery and simulated aircraft physics in the initial scope.
- Do not imply that a flight landed on a specific runway unless evidence supports that association.
- Never present the result as a reliable real-time navigation or safety system.

## Success criterion

A user should be able to teleport to Krakow Airport (EPKK), select an imported day, play an hour of historical traffic, adjust exposure and observe recognizable fountains of departures and arrivals. The same workflow should work at a busier airport without turning the display into an unreadable mass of lines.
