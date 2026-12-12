# frozen_string_literal: true

require_relative "lib/mivu"

Gem::Specification.new do |spec|
  spec.name = "mivu"
  spec.version = Mivu::VERSION
  spec.summary = "Experimental client for the Mivu runtime server (protocol v1)."
  spec.authors = ["Mivu contributors"]
  spec.license = "Apache-2.0"
  spec.files = ["lib/mivu.rb", "README.md"]
  spec.require_paths = ["lib"]
  spec.required_ruby_version = ">= 3.1"
end
