//! Core domain models, parsers, geospatial helpers, and trajectory segmentation for FlightShadow.

pub mod airports;
pub mod flow;
pub mod geo;
pub mod geo_layers;
pub mod live;
pub mod readsb;
pub mod segmentation;

/// Parser contract version stored in import manifests.
pub const PARSER_VERSION: &str = "readsb-trace-v1";
