Map overlays
============
Put GeoJSON files (.geojson) in this folder and they appear as switchable
layers in the map's layer menu (top-right), named after the file.

Lines are colored by depth when the features have a depth-like property
(depth, DEPTH, abs_depth, DEPTH_FT, depth_m, CONTOUR, ...), shallow = yellow,
deep = purple, and hovering a line shows its depth.

Lake Mendota depth contours: UW-Madison's North Temperate Lakes LTER program
(lter.limnology.wisc.edu, Data Catalog, search "bathymetry") publishes Madison-
area lake bathymetry. If it comes as a shapefile (.zip), convert it at
mapshaper.org: drag the .zip in, Export, GeoJSON. Save it here as e.g.
"Lake Mendota depth.geojson", then reload the map page.
