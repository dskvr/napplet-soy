{
  # soyLI has moved to its dedicated repository at https://github.com/soytec/soyli.
  # This minimal forwarding flake preserves existing `github:soytec/napplet-soy`
  # flake consumers by delegating packages, apps, NixOS modules, and overlays.
  description = "Forwarding flake for soyLI (moved to github:soytec/soyli)";

  inputs = {
    soyli.url = "github:soytec/soyli";
  };

  outputs =
    { soyli, ... }:
    {
      inherit (soyli)
        packages
        apps
        nixosModules
        overlays
        ;
    };
}
