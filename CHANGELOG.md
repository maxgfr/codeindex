# Changelog

All notable changes to this project are documented here, generated automatically from the [Conventional Commits](https://www.conventionalcommits.org/) by [semantic-release](https://github.com/semantic-release/semantic-release).

## [2.32.13](https://github.com/maxgfr/codeindex/compare/v2.32.12...v2.32.13) (2027-01-01)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([5dbbe3b](https://github.com/maxgfr/codeindex/commit/5dbbe3bfd4c00a5130825f8a7cc409cb3243d823))

## [2.32.12](https://github.com/maxgfr/codeindex/compare/v2.32.11...v2.32.12) (2026-12-25)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([3a42142](https://github.com/maxgfr/codeindex/commit/3a421427c10a97c4f5ce688fc7c04c4501332a49))

## [2.32.11](https://github.com/maxgfr/codeindex/compare/v2.32.10...v2.32.11) (2026-12-24)

### Bug Fixes

* **ast:** keep indexing after a file has trapped the wasm module ([6b23981](https://github.com/maxgfr/codeindex/commit/6b2398173909671908de51228f972cfca8efd62f))
* **bind:** bind a JS/TS named import to the module it names ([5035df8](https://github.com/maxgfr/codeindex/commit/5035df8aa5f8e6efeecd13488ea5a7905eff18db))
* **bind:** bind no name imported from outside the repository to a homonym ([737a826](https://github.com/maxgfr/codeindex/commit/737a826c688b2b9a0e219c02b6a02f3353a2f03c))
* **bind:** call a function nested in another only from inside it ([6fa4c15](https://github.com/maxgfr/codeindex/commit/6fa4c15a95f61725197fb589c7b38950122be431))
* **bind:** know Python's standard library from a module of the same name ([8c6b5a2](https://github.com/maxgfr/codeindex/commit/8c6b5a28a70c4e564dd48ab7740d600aa0c8094b))
* **c:** read a prototype followed by a long comment in linear time ([6b66d22](https://github.com/maxgfr/codeindex/commit/6b66d22d7dfc47af127f5f2dd0c9375cc0b9620e))
* **delta:** name every importer of a removed Python module ([d75de1f](https://github.com/maxgfr/codeindex/commit/d75de1f3daaea142ac63458c6d8168b09c4cc6e2))
* **delta:** report no declaration a pure deletion only touches ([655e35e](https://github.com/maxgfr/codeindex/commit/655e35e4bc2f72b0b637c3f91eb4e0a5b6f15188))
* **imports:** find a file module declared inside an inline Rust module ([fc0ac2d](https://github.com/maxgfr/codeindex/commit/fc0ac2d170c09a35b43be672239ab545da9ceb00))
* **imports:** read `super` in an inline Rust module from that module ([610640b](https://github.com/maxgfr/codeindex/commit/610640b0246eb159e58273ef39dab34cf5c4f865))
* **imports:** read no import out of a comment or a heredoc in ten languages ([2ccdc1b](https://github.com/maxgfr/codeindex/commit/2ccdc1b4e475e836e22a909c10f97d5398b46e75))
* **imports:** read the package of a Java or C# file in linear time ([e3a19b9](https://github.com/maxgfr/codeindex/commit/e3a19b92e5f03217fb66d9c0e10ad204e03b910f))
* **index:** write and read a cache.json longer than a string can be ([4044eb8](https://github.com/maxgfr/codeindex/commit/4044eb8a12c0bf7347cd7dd5adc3fcee33520500))
* **python:** let a later `__all__ = […]` replace the earlier one ([5c966b5](https://github.com/maxgfr/codeindex/commit/5c966b5329fb2fe9015afa0b6452eda7f4e20049))
* **resolve:** match package.json wildcards in the order Node does ([0308405](https://github.com/maxgfr/codeindex/commit/030840520f5ca6efde5235489a3d3b500d5041c0))
* **resolve:** read a shared tsconfig base once ([66fc3f6](https://github.com/maxgfr/codeindex/commit/66fc3f66fd192ebed8be3ea32bf28f7cea19f823))
* **resolve:** survive a package.json or tsconfig.json that holds null ([2e709b2](https://github.com/maxgfr/codeindex/commit/2e709b2e9ac72caf2cfcaf542079e3a9da6c0e85))
* **search:** judge a qualified name by the files that hold all its parts ([c324f49](https://github.com/maxgfr/codeindex/commit/c324f490a451756d0bcfc93d0a3dd4ac0e1238ce))
* **symbolgraph:** keep two nested members of one name apart ([4558eb7](https://github.com/maxgfr/codeindex/commit/4558eb7bf1e9cf9976c0591f8c525853890a869d))

### Performance Improvements

* **cli:** read or build only the artifact a command uses ([6bf06d0](https://github.com/maxgfr/codeindex/commit/6bf06d095d57d2c025b375990be44509bcb4ed33))
* **resolve:** look once for a Python import that no root holds ([018b305](https://github.com/maxgfr/codeindex/commit/018b305b5f9b3f1db21ee2491c5db485c6a0d220))
* **resolve:** remember where a Go import path leads ([3c4f8ad](https://github.com/maxgfr/codeindex/commit/3c4f8ad65b1dc43a48379067e37c20a08d317967))
* **scan:** keep no source text alive behind a record's strings ([0e1bc4e](https://github.com/maxgfr/codeindex/commit/0e1bc4ea9721715478f71f08af9646264813dcd3))

## [2.32.10](https://github.com/maxgfr/codeindex/compare/v2.32.9...v2.32.10) (2026-12-24)

### Bug Fixes

* **cache:** read again the C# files of an index written by extractor 32 ([1383c0e](https://github.com/maxgfr/codeindex/commit/1383c0e83bc1073a2c56ffed13aac03e7b0ef312))
* **delta:** name no symbol from the lines of a partly staged file ([1c7e046](https://github.com/maxgfr/codeindex/commit/1c7e046e9064df96beb78c9c5252e6dac98e81d1))
* **imports:** read a C# using written from the global namespace ([7724379](https://github.com/maxgfr/codeindex/commit/772437911273b5fe7e76d266cbdd26cbb9d6bb6c))
* **resolve:** link a C# `using static` to the file that declares the type ([e31e94c](https://github.com/maxgfr/codeindex/commit/e31e94cd0cff1e089279b4b6d26c1e983c2a6e43))

## [2.32.9](https://github.com/maxgfr/codeindex/compare/v2.32.8...v2.32.9) (2026-12-24)

### Bug Fixes

* **imports:** read a PHP include whose path holds a quote ([9e1f16f](https://github.com/maxgfr/codeindex/commit/9e1f16fd0e9219f303b03b2308ae659bc6b4ad68))

## [2.32.8](https://github.com/maxgfr/codeindex/compare/v2.32.7...v2.32.8) (2026-12-24)

### Bug Fixes

* **ast:** count a bare Ruby name as a call to the method the file declares ([fca1722](https://github.com/maxgfr/codeindex/commit/fca17224c3e773ebb7273d24f5842e100f1da327))
* **ast:** index what a Java, C# or Scala method declares in its body ([9081ae5](https://github.com/maxgfr/codeindex/commit/9081ae54ffdef0680ff1acf1e916ae567fee8360))
* **cli:** keep the previous file when the disk is full ([8f65991](https://github.com/maxgfr/codeindex/commit/8f6599173097cbf0f699129aa9e044d11e64e7d2))
* **edit:** refuse a member that belongs to another class now ([cbb692f](https://github.com/maxgfr/codeindex/commit/cbb692f99abc59d422f507050774d8996983680d))
* **embed:** never pass an image that gives a vector without a direction ([2d64013](https://github.com/maxgfr/codeindex/commit/2d6401379e38162a21906f51ee7ad112d12dffb9))
* **resolve:** link an angle-bracket include to the repo's own header ([362fb27](https://github.com/maxgfr/codeindex/commit/362fb274c469f48eb45ca294571f4b5f374cbcee)), closes [#include](https://github.com/maxgfr/codeindex/issues/include)

## [2.32.7](https://github.com/maxgfr/codeindex/compare/v2.32.6...v2.32.7) (2026-12-23)

### Bug Fixes

* **ast:** cut a C# alias target at its first type argument in one pass ([7dd8f41](https://github.com/maxgfr/codeindex/commit/7dd8f413cf8a547454dcf5744051796bb386fa75))
* **bind:** do not read a very long C# alias again at each call ([4efec91](https://github.com/maxgfr/codeindex/commit/4efec91c5cbdb80b15e1190336999a7fcf5c388c))
* **bind:** resolve C# aliases under a long namespace in linear time ([c5a257a](https://github.com/maxgfr/codeindex/commit/c5a257ab96f3a7abf4330d3d093791928e55bb54))
* **bind:** tell two C# classes of one name apart by the namespace written ([37a5189](https://github.com/maxgfr/codeindex/commit/37a518956438d869606578ec570beab8695e4ca2))
* **calls:** bind a C# call by the type it names, never by its name alone ([d427580](https://github.com/maxgfr/codeindex/commit/d427580ba9a9631684b5854bb2ac4dd98cff44c3))
* **calls:** bind a C# using alias to the class of its own namespace ([f1838d6](https://github.com/maxgfr/codeindex/commit/f1838d66b0f086ba4e95f9430e55085440b1c72a))
* **calls:** give C# members, casts and variables one rule ([6ee531a](https://github.com/maxgfr/codeindex/commit/6ee531a31263a19de1a552dda8be0bad33954dcb))
* **cli:** never write an index file through a link ([f6d082a](https://github.com/maxgfr/codeindex/commit/f6d082ad2747adc7eee5e5240d7b72e29cf17f47))
* **csharp:** index the declarations of a file its grammar cannot fully parse ([6959ea0](https://github.com/maxgfr/codeindex/commit/6959ea0683cad8cec3a9d670fa1a1525a0110fef))
* **delta:** report a git command that fails instead of an empty answer ([8bc5196](https://github.com/maxgfr/codeindex/commit/8bc51967ea0d2e3030d3ab5f753ef3fd22f1ce92))
* **edit:** report the members beside a replaced constructor ([d2faf45](https://github.com/maxgfr/codeindex/commit/d2faf45b504f57de96527bd13d38331f10d1d73d))
* **edit:** say which other declaration the replaced lines held ([40b8f2d](https://github.com/maxgfr/codeindex/commit/40b8f2d49b6a44d862099e0fad29ca3946b9c7f3))
* **embed:** fail the image comparison when a text gets no vector ([996e404](https://github.com/maxgfr/codeindex/commit/996e404b3fa32eec717b596cf1403d44bc6c9253))
* **embed:** keep the credentials of a configured URL out of every output ([8659609](https://github.com/maxgfr/codeindex/commit/8659609ffd5b055d2794392ea2cb226d19017266))
* **embed:** update the vulnerable dependencies of the embedding image ([01d0483](https://github.com/maxgfr/codeindex/commit/01d0483b611af2356db1a9454ec814b7fcaee9e2))
* hide the credentials of a URL written without a scheme ([2b41439](https://github.com/maxgfr/codeindex/commit/2b41439863bd9f510ec4c1611ce3a1fc05278fb1))
* **imports:** read past a PHP heredoc that holds nothing ([0920ea9](https://github.com/maxgfr/codeindex/commit/0920ea99d4614dfd1d61e1982d6c900dc912a0f0))
* **imports:** read past a PHP shell command holding an odd quote ([fde374a](https://github.com/maxgfr/codeindex/commit/fde374a09674697e8d81df628536b0494297122e))
* **imports:** read PHP's require wherever it is code, never in a string ([edd90ff](https://github.com/maxgfr/codeindex/commit/edd90ffff2bec66e5c8ec95f61dde88623bf3a3f))
* **index:** compare --repo and --out by their real paths ([376e778](https://github.com/maxgfr/codeindex/commit/376e7780d70178c9d629d2cf7af64d3263d3a21c))
* **index:** keep an index fresh when a document links to the index itself ([f89ead6](https://github.com/maxgfr/codeindex/commit/f89ead6fe7187c69d1de852cf839806c37f54a08))
* **index:** notice that the last file of a language was deleted ([ca2bf1d](https://github.com/maxgfr/codeindex/commit/ca2bf1df78af29b0d9720153e1a3034e984b8b03))
* **index:** notice when a linked file outside the index appears or goes ([15a7cae](https://github.com/maxgfr/codeindex/commit/15a7caedc421fb0feaf1bda8736f492eeac92b51))
* **index:** place a percent-encoded link before asking the disk about it ([8f4ed7e](https://github.com/maxgfr/codeindex/commit/8f4ed7e5b7ed538323a53ae2ae866f5f327f34ee))
* **index:** refuse an index file that links out of the repository ([22c291e](https://github.com/maxgfr/codeindex/commit/22c291e3eec485bbff780d569676972a60ead3fe))
* **index:** resolve a linked path without a call per segment ([979279e](https://github.com/maxgfr/codeindex/commit/979279e3a443fd15096c46842e2209ecffd56dba))
* **scan:** count none of the index's own files under --max-files ([4c6e82f](https://github.com/maxgfr/codeindex/commit/4c6e82ff977480667bc852f7fb9b37cefd14c515))
* **walk:** skip a file for what it is before its size ([e4d890c](https://github.com/maxgfr/codeindex/commit/e4d890ca732fec29ad94e43edf6a9d13c934affa))

## [2.32.6](https://github.com/maxgfr/codeindex/compare/v2.32.5...v2.32.6) (2026-12-22)

### Bug Fixes

* **calls:** a bare PHP call reaches functions, never methods ([5511616](https://github.com/maxgfr/codeindex/commit/55116161b266f1e32af9a3ff1b8c8094477c1d83))
* **calls:** a computed callee names no function, and a directory import reaches index.d.ts ([52099fb](https://github.com/maxgfr/codeindex/commit/52099fb9ef092c36d9696a02b9e9d2e486281a5e))
* **calls:** leave Ruby's own method names to Ruby ([7031c8c](https://github.com/maxgfr/codeindex/commit/7031c8c3e783c6a2e5be2b3283c2306aad69b289))
* **calls:** read the partial declarations of one C# type as one type ([932d0bc](https://github.com/maxgfr/codeindex/commit/932d0bcd298198175060f27706cfed44e656d3ef))
* **calls:** read the receiver of a C# ?. call from the access around it ([61aee63](https://github.com/maxgfr/codeindex/commit/61aee6343aad714faa102f391ad9471980bcbe0a))
* **calls:** record a call to any name a declaration may have ([e1c08b6](https://github.com/maxgfr/codeindex/commit/e1c08b66072e7a1ef899bc4ea847f3361cfbbc8e))
* **imports:** keep PHP's require after an arrow, a plus, a yield or a comment ([812c4c7](https://github.com/maxgfr/codeindex/commit/812c4c7b36c60e816cda4677a5a838743824cad3))
* **imports:** read a Go line's comments in one pass ([31937f3](https://github.com/maxgfr/codeindex/commit/31937f3f0cfb3e9a7aae5fc29d7dd5fce44f73c8))
* **imports:** read Go imports from the import declarations alone ([b723f71](https://github.com/maxgfr/codeindex/commit/b723f71ef6426b00331e53f56797f8c00f1362dd))
* **imports:** read PHP's require where an expression starts ([c3c0dd8](https://github.com/maxgfr/codeindex/commit/c3c0dd8b22b9b8d6afb07a9321bd3996d79f4749))
* **symbols:** index the declarations a statement or an unnamed namespace holds ([3e210c6](https://github.com/maxgfr/codeindex/commit/3e210c6ebd79e482fb04d05b7ff063463fa52d9d))
* **symbols:** keep block members and file-local names what they are ([17283dd](https://github.com/maxgfr/codeindex/commit/17283dd3bd39ec2420c5670aa756fbe205d18ecc))

## [2.32.5](https://github.com/maxgfr/codeindex/compare/v2.32.4...v2.32.5) (2026-12-14)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([4d27e82](https://github.com/maxgfr/codeindex/commit/4d27e82e17c3db79d75fa8c9e90a4844ced3e51d))

## [2.32.4](https://github.com/maxgfr/codeindex/compare/v2.32.3...v2.32.4) (2026-12-11)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([0ec304a](https://github.com/maxgfr/codeindex/commit/0ec304a800a1e3b9ea81c7a8f9c13c26cfda5091))

## [2.32.3](https://github.com/maxgfr/codeindex/compare/v2.32.2...v2.32.3) (2026-12-09)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([e5483ef](https://github.com/maxgfr/codeindex/commit/e5483ef0bf3fb21155f59dcba00310e91c217b21))

## [2.32.2](https://github.com/maxgfr/codeindex/compare/v2.32.1...v2.32.2) (2026-11-30)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([ee4f8fc](https://github.com/maxgfr/codeindex/commit/ee4f8fcbe6ce550e4761ef40b78d9d16dbbf7781))

## [2.32.1](https://github.com/maxgfr/codeindex/compare/v2.32.0...v2.32.1) (2026-11-27)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([6a9423b](https://github.com/maxgfr/codeindex/commit/6a9423beebb340d611f538fc7334590b0756249a))

## [2.32.0](https://github.com/maxgfr/codeindex/compare/v2.31.26...v2.32.0) (2026-11-26)

### Features

* **prisma:** extract models, enums, views and types as symbols ([351e74c](https://github.com/maxgfr/codeindex/commit/351e74c641932045f1c682a9cd819daf9cdbcd25)), closes [#55](https://github.com/maxgfr/codeindex/issues/55)

## [2.31.26](https://github.com/maxgfr/codeindex/compare/v2.31.25...v2.31.26) (2026-11-26)

### Bug Fixes

* **search:** segment CJK text into bigrams ([33ceba1](https://github.com/maxgfr/codeindex/commit/33ceba12a5a5c709420dddcfe4f36fd4472223f0)), closes [#54](https://github.com/maxgfr/codeindex/issues/54)
* **walk:** skip agent skills installed from skills-lock.json ([2db1d9d](https://github.com/maxgfr/codeindex/commit/2db1d9db30487fc38cfb86e53ad569a783b68449)), closes [#53](https://github.com/maxgfr/codeindex/issues/53)

## [2.31.25](https://github.com/maxgfr/codeindex/compare/v2.31.24...v2.31.25) (2026-11-20)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([3d8c7eb](https://github.com/maxgfr/codeindex/commit/3d8c7eb0f43842c9293139c25e949d2035d5e0f8))

## [2.31.24](https://github.com/maxgfr/codeindex/compare/v2.31.23...v2.31.24) (2026-11-19)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([b03504c](https://github.com/maxgfr/codeindex/commit/b03504c4ae7e0aac31db975581a653cd9c3f8ef1))

## [2.31.23](https://github.com/maxgfr/codeindex/compare/v2.31.22...v2.31.23) (2026-11-16)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([8445d8e](https://github.com/maxgfr/codeindex/commit/8445d8ee5da9206f7fc168ac91953c050b397520))

## [2.31.22](https://github.com/maxgfr/codeindex/compare/v2.31.21...v2.31.22) (2026-11-14)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([645a675](https://github.com/maxgfr/codeindex/commit/645a675951ede151713e450fabe0d98ca62736ba))

## [2.31.21](https://github.com/maxgfr/codeindex/compare/v2.31.20...v2.31.21) (2026-11-13)

### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([9f47adc](https://github.com/maxgfr/codeindex/commit/9f47adcbaea940cd16809d98627e43295e57271c))

## [2.31.20](https://github.com/maxgfr/codeindex/compare/v2.31.19...v2.31.20) (2026-11-11)

### Bug Fixes

* **cache:** record where a grammar was read as a digest, not a path ([7be484c](https://github.com/maxgfr/codeindex/commit/7be484c4b7b65e645021768bc76aaeb2dd803587))
* **calls:** let a type-named receiver reach its bases, and a capitalised value bind as one ([d60836c](https://github.com/maxgfr/codeindex/commit/d60836c601438df1a912e38b0d6f021cb5d73546))
* **calls:** name a receiver only where the source names one ([939d37d](https://github.com/maxgfr/codeindex/commit/939d37d5a64e99dfe7648234d53ff5502433d59d))
* **calls:** read a JS this as a bare call only in a plain function ([c89c306](https://github.com/maxgfr/codeindex/commit/c89c3063cc0d75d320f57723512f8e255da5770e))
* **calls:** read receivers through every wrapper, and bind a type's only to it ([9644142](https://github.com/maxgfr/codeindex/commit/964414236a9a866071af0268a01700230dd975b5))
* **ci:** build :latest from the release commit even when main moved on ([76e727f](https://github.com/maxgfr/codeindex/commit/76e727f830169d755c8e29676624713420e4f9de))
* **ci:** fail the embed image job when the registry cannot be asked ([3d14927](https://github.com/maxgfr/codeindex/commit/3d14927242edae1f7697183d675d06436232f60a))
* **ci:** read the release commit's position without a SIGPIPE ([cbebd2f](https://github.com/maxgfr/codeindex/commit/cbebd2f4d6b826da9cfbedad274fdb7051b1473c))
* **embed-server:** cap a request body's total read time as well as its idle time ([f9cd27c](https://github.com/maxgfr/codeindex/commit/f9cd27c712093022189134e692fb4465c33e19ea))
* **embed-server:** give a slot back when a request body stalls ([d8b7ff4](https://github.com/maxgfr/codeindex/commit/d8b7ff47c9b690a916af7a8dd64ad371226e5c4f))
* **embed-server:** time a request body out on idleness, not its whole length ([d8ff32a](https://github.com/maxgfr/codeindex/commit/d8ff32ae809d531d45562b94851a2b8fe42044c8))
* **embed:** publish the server fixes as embed image 1.0.2 ([1ac068f](https://github.com/maxgfr/codeindex/commit/1ac068ffb425631b6b8e3ebc74b1400688aea716))
* **embed:** read an endpoint response that starts with a byte-order mark ([26656eb](https://github.com/maxgfr/codeindex/commit/26656eb3f5d323ba898b7184c8826c1a73013f9d)), closes [Buffer#toString](https://github.com/maxgfr/Buffer/issues/toString)
* **git:** read filter drivers from config keys, skip dirty submodules, keep git-lfs ([9537060](https://github.com/maxgfr/codeindex/commit/953706096fcb72ea6c98f1aa80b192c41a3ca420))
* **search:** keep a word's combining marks inside it ([89182da](https://github.com/maxgfr/codeindex/commit/89182da227539dad83d8efae6715f8aa51e9b713))
* **search:** split a word from the emoji presentation marks before it ([4c540c2](https://github.com/maxgfr/codeindex/commit/4c540c2834f78fe9ed07410e610fdef83cca77a1))
* **walk:** read a file the process owns by its owner bits ([40caa81](https://github.com/maxgfr/codeindex/commit/40caa8192491cad0ab67cc43c333b0fb162c61a6))

### Performance Improvements

* **extract:** start no regex-tier call name inside a word ([8976fcf](https://github.com/maxgfr/codeindex/commit/8976fcf05b6163119ae6487d4d66c69d92b9f029))

## [2.31.19](https://github.com/maxgfr/codeindex/compare/v2.31.18...v2.31.19) (2026-11-11)

### Bug Fixes

* **browser:** make existsSync, mkdirSync and ascii decoding answer as Node does ([fa9d801](https://github.com/maxgfr/codeindex/commit/fa9d801c7755f47b6932f855c07f15c20fcd9104))
* **cache:** close four gaps in how cached records are tied to grammar builds ([22a145a](https://github.com/maxgfr/codeindex/commit/22a145a80b81043b5238347ae56607ec788d10b4))
* **cache:** tie cached records to the build of the grammar that parsed them ([0e76a0a](https://github.com/maxgfr/codeindex/commit/0e76a0a0e20000aaa1d2b67c48b2eccaae70ffb2))
* **calls:** a call on an unnamed receiver, or on this/self, is not a bare call ([1eecbd6](https://github.com/maxgfr/codeindex/commit/1eecbd65c62785bc2997b841ea3a897bfb4bbc8a))
* **calls:** restore Rust self::f() and JS prototype this.f(), read generic and indexed receivers right ([da30437](https://github.com/maxgfr/codeindex/commit/da30437bfe3984a42125c39780a09573f4c60414))
* check an edit's target again at write time, and bound what the engine reads back ([11de1ed](https://github.com/maxgfr/codeindex/commit/11de1ed323df16559a5a00e549ed18528eb7fa6d))
* **cli:** read path arguments as paths, and mcp flags strictly ([874c4a7](https://github.com/maxgfr/codeindex/commit/874c4a768681508e65ce9eaca07b5cde273c6a38))
* **cli:** say when a global flag has no effect, and make lsp status and -v answer right ([c14ef15](https://github.com/maxgfr/codeindex/commit/c14ef15099bb49b2a97da939883538a1e21c1962))
* **edit:** insert before a file's first declaration below its licence header ([31c3b53](https://github.com/maxgfr/codeindex/commit/31c3b53f2d96757a8564d76fa33ae8f16b90849e))
* **edit:** never overwrite a change made while an edit was prepared, and write memories atomically ([cb34e8e](https://github.com/maxgfr/codeindex/commit/cb34e8e3575bedf6cbd2c6920fdea6b4d737711f))
* **embed:** bound the server before it reads a request, and version its image for real ([461b70f](https://github.com/maxgfr/codeindex/commit/461b70f211eec5e77417e3e61cd96c813a8471ee))
* **embed:** keep the embedding server local, reproducible and able to recover ([3abda64](https://github.com/maxgfr/codeindex/commit/3abda6439dd4ad2ba95446d5d62649fa7ca3e161))
* **embed:** keep words written with combining marks whole ([5a86166](https://github.com/maxgfr/codeindex/commit/5a8616698df1ab837683003b9d2010a846541171))
* **embed:** notice a model swapped behind the endpoint at once, and cap a chunked response ([a9cf980](https://github.com/maxgfr/codeindex/commit/a9cf980b59ffd1014e5a93bfc806ca4793797ea2))
* **embed:** tokenize words of every script instead of dropping them ([1f6f987](https://github.com/maxgfr/codeindex/commit/1f6f987382eb01411e805dcf5be56231f3eb42b7))
* flag a failed extractor, list a caller line once, seed a delta from the changed file ([fb01c2c](https://github.com/maxgfr/codeindex/commit/fb01c2cddffe1f714a009ab76ddd31cc5e317a99))
* **git:** keep a repository's own clean/process filter from running on delta ([aae031d](https://github.com/maxgfr/codeindex/commit/aae031de83cba6f41db9ee8e9af2e4602f272125))
* **grep:** search the same files on both backends, and bound an MCP search ([8a942b3](https://github.com/maxgfr/codeindex/commit/8a942b3535d75e786052a28c257d0df4819b7db7))
* **ignore:** read a reversed bracket range as git does instead of dropping the rule ([78d86be](https://github.com/maxgfr/codeindex/commit/78d86bea1a34fec2fca91533b7e029a29da4a667))
* **mcp:** let onboard run when it writes nothing, and name the profiles a refused tool is in ([e2fa14a](https://github.com/maxgfr/codeindex/commit/e2fa14a560b8ed4ae1aa80558b6b5a80afa219d9))
* **mcp:** make the --repo pin a boundary, and a profile without write tools read-only ([f5fe67e](https://github.com/maxgfr/codeindex/commit/f5fe67ee7b8973b7c7cb33ddd159669341fe9877))
* **mcp:** one initialize per session, an answer to every request, and a bounded message ([f7d1144](https://github.com/maxgfr/codeindex/commit/f7d1144d99a7a57bc327c42e3773494a0bf10153))
* **query:** return copies of the scan's symbol records ([eb58224](https://github.com/maxgfr/codeindex/commit/eb58224facd578950153042ac583a3f1489a671f))
* **rewrite:** rewrite git grep only where it searches the files the engine does ([6607109](https://github.com/maxgfr/codeindex/commit/6607109712f64562e0ed074dded4cf78944d5752))
* **scan:** do not count the newline that ends a file as one more line ([fe57fdd](https://github.com/maxgfr/codeindex/commit/fe57fdd5ebdb3d0dd2c9121477aa693bc624f2c9))
* **search:** give a file named with a pipe its own imports in the import PageRank ([029567e](https://github.com/maxgfr/codeindex/commit/029567edc68cb6e1af76201b34ab92fb04ff4cb2))
* validate what the engine reads back from ripgrep, embedding files, endpoints and lsp.json ([1bea07c](https://github.com/maxgfr/codeindex/commit/1bea07c52997122c5f739b2c2d3bc68b41fdd215))
* **walk:** decide in the walk that a file cannot be read, so every caller agrees ([02f49b1](https://github.com/maxgfr/codeindex/commit/02f49b11b4b8445adb445783457d00f426ca21bb))
* **walk:** report what cannot be read instead of dropping or emptying it ([02a7368](https://github.com/maxgfr/codeindex/commit/02a7368bbd4bb73dbf0a72c17b9b467114ebb933))
* **workspaces:** match an astral character in a workspace glob, and test two fixes that had none ([f94e566](https://github.com/maxgfr/codeindex/commit/f94e5667c1b0be7299dcd988ad96a44def738e82))

### Performance Improvements

* **bind:** ask once per file whether it is a test case ([64e3ceb](https://github.com/maxgfr/codeindex/commit/64e3ceb7e884e83c48188ce044b4534807b093ea))
* **resolve:** memoize the Ruby lib-root and PHP PSR-4 probes, as C's ([c840844](https://github.com/maxgfr/codeindex/commit/c840844d5172131700bd19314b9cf28a1b5118bd))

## [2.31.18](https://github.com/maxgfr/codeindex/compare/v2.31.17...v2.31.18) (2026-11-11)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([da1adc1](https://github.com/maxgfr/codeindex/commit/da1adc15e9b90375b90474492094bcc0f8aa6d75))

## [2.31.17](https://github.com/maxgfr/codeindex/compare/v2.31.16...v2.31.17) (2026-11-10)


### Bug Fixes

* **ast:** keep a receiver named with $, a private field or an instance variable ([bb57265](https://github.com/maxgfr/codeindex/commit/bb57265c613fb0e9a6f4b3699795324129681ad6))
* **browser:** encode UTF-16LE in the Buffer shim ([dd0383b](https://github.com/maxgfr/codeindex/commit/dd0383b95f04b2a801b315f1a6e813f5e76d726a))
* **cli:** refuse inherited names as commands and answer --help for mcp and rewrite ([29290e2](https://github.com/maxgfr/codeindex/commit/29290e299329a2aa14df0cd79e5ddbdec8d5cc70))
* **embed:** cut texts to the endpoint's limit instead of failing the whole build ([cec5633](https://github.com/maxgfr/codeindex/commit/cec5633316bca44c306102d1ec71cbb2af097733))
* **git:** keep a repository's git config from running a command, guard public diff bases ([19ac12e](https://github.com/maxgfr/codeindex/commit/19ac12efb69bfe842b39f1ef00c2a2f1c3aac1be))
* **glob:** match globs, .gitignore and workspace patterns without backtracking ([b651ab7](https://github.com/maxgfr/codeindex/commit/b651ab7528d046c42d30b25794d8b25f5fa2cda5))
* **grammars:** never install an unverified archive, and bound every download ([bae1f22](https://github.com/maxgfr/codeindex/commit/bae1f2290bb603e8036ebf8d99ad060fc65f0a44))
* **lsp:** cap time budgets at the longest delay a timer takes ([63870d9](https://github.com/maxgfr/codeindex/commit/63870d94259c80c777b707dcf8fc09f8a441f578))
* **lsp:** never read a server's own request as a reply, and resolve dot segments in URIs ([d433078](https://github.com/maxgfr/codeindex/commit/d43307822c3651e620faa4cea3413bef8b05feb1))
* **mcp:** limit --trust-lsp-config to the pinned repository ([b59f839](https://github.com/maxgfr/codeindex/commit/b59f839806bfef571ab38563697c9a65b5c094d1))
* **pool:** start extraction workers on Node 18 ([1f36c76](https://github.com/maxgfr/codeindex/commit/1f36c7656191b77a7d3b791bf038b5b34511577e))
* **rewrite:** decline several patterns when one holds a back-reference ([08887cd](https://github.com/maxgfr/codeindex/commit/08887cdcdf4dbdd8e3f1959dda4d45e0091ed85b))


### Performance Improvements

* **grep:** prune the JavaScript backend's walk by scope ([6b02508](https://github.com/maxgfr/codeindex/commit/6b02508f5d67a93e0bc36ca978003697a173c784))
* **resolve:** memoize the C/C++ include-root probe per spec ([a8e62ec](https://github.com/maxgfr/codeindex/commit/a8e62ec3fdc258601e1d5802ae4ee1dc9c403e44)), closes [#include](https://github.com/maxgfr/codeindex/issues/include)
* **traverse:** take a Go package's importers once per closure ([4267211](https://github.com/maxgfr/codeindex/commit/4267211efdac96b01d9449f2a202d6e7dadcce2e))
* **workspaces:** look a path's package up through its ancestors ([82b89ec](https://github.com/maxgfr/codeindex/commit/82b89ec3bd716ac382197da962b38cf1a5fb3695))

## [2.31.16](https://github.com/maxgfr/codeindex/compare/v2.31.15...v2.31.16) (2026-11-09)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([4267778](https://github.com/maxgfr/codeindex/commit/426777851bf1e60eb2c3c33b59711b15261bd2cd))

## [2.31.15](https://github.com/maxgfr/codeindex/compare/v2.31.14...v2.31.15) (2026-11-08)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([1a04b03](https://github.com/maxgfr/codeindex/commit/1a04b034eb56bb74384f2c9b296654a1054335ad))

## [2.31.14](https://github.com/maxgfr/codeindex/compare/v2.31.13...v2.31.14) (2026-10-31)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([99a6210](https://github.com/maxgfr/codeindex/commit/99a62102fcf7714fa185c553aaefbfa0e4d98b61))

## [2.31.13](https://github.com/maxgfr/codeindex/compare/v2.31.12...v2.31.13) (2026-10-27)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([2ba57c7](https://github.com/maxgfr/codeindex/commit/2ba57c7d3a3d32349ec92e899701d00640464ea6))

## [2.31.12](https://github.com/maxgfr/codeindex/compare/v2.31.11...v2.31.12) (2026-10-25)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([476ccb4](https://github.com/maxgfr/codeindex/commit/476ccb43e3c48b6f122470509e051332e67e2331))

## [2.31.11](https://github.com/maxgfr/codeindex/compare/v2.31.10...v2.31.11) (2026-10-19)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([1ea8f8e](https://github.com/maxgfr/codeindex/commit/1ea8f8e916420f0ffe5cb1e491961f7fb32508f5))

## [2.31.10](https://github.com/maxgfr/codeindex/compare/v2.31.9...v2.31.10) (2026-10-13)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([240e35f](https://github.com/maxgfr/codeindex/commit/240e35f873b29d7c6d3104093a6372841aaa4eb0))

## [2.31.9](https://github.com/maxgfr/codeindex/compare/v2.31.8...v2.31.9) (2026-10-12)


### Bug Fixes

* **bind:** super reaches the base class; Rust variants and paths; Go literal receivers ([#35](https://github.com/maxgfr/codeindex/issues/35)) ([6dfe9f8](https://github.com/maxgfr/codeindex/commit/6dfe9f802370832e8a0029160b4eb0f54513e9b9))

## [2.31.8](https://github.com/maxgfr/codeindex/compare/v2.31.7...v2.31.8) (2026-10-12)


### Bug Fixes

* say what an answer could not see; bind Rust paths and same-line calls ([#34](https://github.com/maxgfr/codeindex/issues/34)) ([dc6b0a8](https://github.com/maxgfr/codeindex/commit/dc6b0a841c4fbc096e1a51b19c6fafbe9ccb6d22))

## [2.31.7](https://github.com/maxgfr/codeindex/compare/v2.31.6...v2.31.7) (2026-10-12)


### Bug Fixes

* **deps:** bump transitive handlebars to 4.7.10 ([#33](https://github.com/maxgfr/codeindex/issues/33)) ([996a291](https://github.com/maxgfr/codeindex/commit/996a29116ee4e3a42682d27bda23cf587ae4f2ae)), closes [#26](https://github.com/maxgfr/codeindex/issues/26) [#27](https://github.com/maxgfr/codeindex/issues/27) [#28](https://github.com/maxgfr/codeindex/issues/28)

## [2.31.6](https://github.com/maxgfr/codeindex/compare/v2.31.5...v2.31.6) (2026-10-12)


### Bug Fixes

* harden codeindex against real-world repositories ([#32](https://github.com/maxgfr/codeindex/issues/32)) ([0a0b8f2](https://github.com/maxgfr/codeindex/commit/0a0b8f23d0f3223615a902d1a6c42f3057e8eb13))

## [2.31.5](https://github.com/maxgfr/codeindex/compare/v2.31.4...v2.31.5) (2026-10-09)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([2922bb3](https://github.com/maxgfr/codeindex/commit/2922bb3c36fc813f20cfa24fa48af2d0ff4a82fc))

## [2.31.4](https://github.com/maxgfr/codeindex/compare/v2.31.3...v2.31.4) (2026-10-05)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([ae5a3a8](https://github.com/maxgfr/codeindex/commit/ae5a3a88d5bf61e00844ddc053e37caae1b4992e))

## [2.31.3](https://github.com/maxgfr/codeindex/compare/v2.31.2...v2.31.3) (2026-10-05)


### Bug Fixes

* **deps:** bump transitive undici to 6.29.0 and 7.30.0 ([#26](https://github.com/maxgfr/codeindex/issues/26)) ([74f1ad4](https://github.com/maxgfr/codeindex/commit/74f1ad4c9ea5fa426fee1f28060b17c132cc02bc)), closes [#16](https://github.com/maxgfr/codeindex/issues/16) [#22](https://github.com/maxgfr/codeindex/issues/22) [#23](https://github.com/maxgfr/codeindex/issues/23) [#24](https://github.com/maxgfr/codeindex/issues/24)

## [2.31.2](https://github.com/maxgfr/codeindex/compare/v2.31.1...v2.31.2) (2026-10-01)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([ac4c79e](https://github.com/maxgfr/codeindex/commit/ac4c79e594c15c77a5773d3af9ee30e95917a0de))

## [2.31.1](https://github.com/maxgfr/codeindex/compare/v2.31.0...v2.31.1) (2026-09-30)


### Bug Fixes

* **js-ts:** keep the `export default Foo;` pass linear on comment runs ([d8c9a47](https://github.com/maxgfr/codeindex/commit/d8c9a4713faf3ea0d7b6ad045d5f9b9602602ba1))

# [2.31.0](https://github.com/maxgfr/codeindex/compare/v2.30.1...v2.31.0) (2026-09-29)


### Bug Fixes

* **binders:** bind a call site by its receiver, imports and package ([1252319](https://github.com/maxgfr/codeindex/commit/125231904ba49ac804c71358fd8b8b2c549a6781))
* **cache:** reject a persisted ref whose soft flag is not `true` ([52a858d](https://github.com/maxgfr/codeindex/commit/52a858d5194af83afd432ca94225856ddc853937))
* **ci:** read pre-epoch --since windows on newer git, detect ripgrep directly ([f80c222](https://github.com/maxgfr/codeindex/commit/f80c222febd8cb47d060d153f8798fd16fe65512))
* **cli:** warn when a read command answers from an empty scan ([2188218](https://github.com/maxgfr/codeindex/commit/2188218ec71534fb254e61b27e42317a5f51d665))
* **complexity:** count code only, skip containers, score nested functions apart ([5a593f1](https://github.com/maxgfr/codeindex/commit/5a593f122c81e2f1e57550abf61f5db0ba714307))
* **deadcode:** per-symbol reference evidence, callables by default, manifest roots ([21042be](https://github.com/maxgfr/codeindex/commit/21042be7e57246444a713743efa3963b95dafc4a))
* **delta,complexity:** review the first commit, and refuse unknown file targets ([5e5beac](https://github.com/maxgfr/codeindex/commit/5e5beace3e8348f95cceefe1a627fb66fa24f69f))
* **delta:** trace importers of deleted and renamed files ([6d0b296](https://github.com/maxgfr/codeindex/commit/6d0b2969754ebc0b6ff50234f7ae3244ce3ac735))
* **edit:** follow operator continuations in regex-tier spans ([50e605e](https://github.com/maxgfr/codeindex/commit/50e605efbcff08af4258ea75e09c26dc4f6c63b1))
* **edit:** never insert above Rust inner docs and attributes ([2b15c03](https://github.com/maxgfr/codeindex/commit/2b15c03bb894c259700c745a238bfbb2cb937ba4))
* **edit:** verify symbolic edits instead of splicing guessed spans ([ee6ad1c](https://github.com/maxgfr/codeindex/commit/ee6ad1c6618df1ebde925ddc8460151de2e6504a))
* **embed:** degrade a broken model.json to lexical instead of exiting 2 ([e06391f](https://github.com/maxgfr/codeindex/commit/e06391f36984c914e09c898a84960ef8831ed536))
* **extract:** choose capped call sites in source order, not name order ([e0393e8](https://github.com/maxgfr/codeindex/commit/e0393e824b946674f7a1afabf9424fb479758f6a))
* **extract:** declare every name of a multi-name declaration ([9b794c0](https://github.com/maxgfr/codeindex/commit/9b794c0043949c1b8e805471872743ebd1894bbe))
* **extract:** index bundles without their copies of the sources' symbols ([42eb965](https://github.com/maxgfr/codeindex/commit/42eb9655cf1105a0c935f283bd5b1fee7de4099b))
* **extract:** index Elixir definitions with a `when` guard ([48e50b2](https://github.com/maxgfr/codeindex/commit/48e50b2a7f96f04efb0e4560b7249b61b2785e84))
* **extract:** index minified JavaScript without its symbols, and flag it ([8ffefb5](https://github.com/maxgfr/codeindex/commit/8ffefb523493d90e6c2dc6eae8f3eab2aaea07c6))
* **extract:** index Ruby singleton-class, inline-visibility and factory-class methods ([f3c31c2](https://github.com/maxgfr/codeindex/commit/f3c31c22ecd18fde9c30b009a9649d92d5c44c34))
* **extract:** keep comments and bodies out of signatures ([8e59545](https://github.com/maxgfr/codeindex/commit/8e595459798438336c14a5779857523c6a8bf076)), closes [#define](https://github.com/maxgfr/codeindex/issues/define)
* **extract:** keep one-letter callees in the AST tier ([a251b76](https://github.com/maxgfr/codeindex/commit/a251b761f3d4ae3785ba361193733ddebd8ace5f))
* **extract:** make a Lua table function a member of its table ([58f5cb1](https://github.com/maxgfr/codeindex/commit/58f5cb1117e76ccaa6087cb734242d377d3ab38a))
* **extract:** name CommonJS default exports and walk anonymous default classes ([6343f9c](https://github.com/maxgfr/codeindex/commit/6343f9c2f8f83c6ef42cd3ea04992dcaf87562a0))
* **extract:** read declarations, docs and spans on the regex tier ([7c4a77f](https://github.com/maxgfr/codeindex/commit/7c4a77f34b9c0d183db826101d0d31ac05ba3f7a))
* **extract:** read Python strings and non-leaf strings in the AST tier ([feb54a3](https://github.com/maxgfr/codeindex/commit/feb54a374b0c9dc37dc46e23e22535a3a9419c82))
* **extract:** read setext headings and skip indented code in markdown ([49b9125](https://github.com/maxgfr/codeindex/commit/49b9125bdf1536ac6d9388674721467ca2671bbf))
* **extract:** record each config scalar once, as a number or a string ([8877c5c](https://github.com/maxgfr/codeindex/commit/8877c5c6a51231bfa6f5d8172beef5ebf04781a5))
* **extract:** recover declarations the AST walk dropped or misread ([bedb420](https://github.com/maxgfr/codeindex/commit/bedb4206a7abe7fdaf7be72bd03e581fedf2f0da)), closes [#define](https://github.com/maxgfr/codeindex/issues/define)
* **extract:** scan imports from code only, in linear time, on both tiers ([37ad6d6](https://github.com/maxgfr/codeindex/commit/37ad6d658690cfc9e0d3b4c079bd52e1392cc232))
* **extract:** scope `export { … }` lists to the bindings they name ([42cab94](https://github.com/maxgfr/codeindex/commit/42cab9480d2b4eeedd2547f0fbb4b9ea4411399f))
* **extract:** stop indexing Dart call sites and keywords as functions ([0074519](https://github.com/maxgfr/codeindex/commit/00745192681818234c5302d66a3fe8463208fb4d))
* **extract:** summarize a file from its description, not its license ([57ad935](https://github.com/maxgfr/codeindex/commit/57ad9359c90dbabc4a2c81327d81ce95e2fd9150)), closes [#pragma](https://github.com/maxgfr/codeindex/issues/pragma)
* **git:** read history and diffs relative to --repo, immune to user config ([48810e5](https://github.com/maxgfr/codeindex/commit/48810e5f1508fc201002b61a9ceada3f68e3e3ab))
* **grep:** bound time and output, share one universe and dialect across backends ([abaebb9](https://github.com/maxgfr/codeindex/commit/abaebb9e7349fabe4a594f464ff77f280392443c))
* **grep:** pass rg only exclusions it reads the way the engine does ([a99cb56](https://github.com/maxgfr/codeindex/commit/a99cb569f2d1c866db991757e6638544a95e268f))
* **impact:** no impossible Go dependents, and a package's files have importers ([e8646c5](https://github.com/maxgfr/codeindex/commit/e8646c5e0d89ac40cd97fc682c1aeb04c92890de))
* **index:** make persisted-index reuse honour everything it depends on ([814af1f](https://github.com/maxgfr/codeindex/commit/814af1fb5035be4a16568bc7f069d3ddd4d784fa))
* **integration:** a symbolic edit also revokes the --watch proven walk ([1230771](https://github.com/maxgfr/codeindex/commit/1230771ebf0c8f51194e931847f8e09ff5191727))
* **integration:** align navigation's tests with resolve, extract-imports and mcp ([6379aa6](https://github.com/maxgfr/codeindex/commit/6379aa6eb4771259b86b6c3e0d7aa05de314151a))
* **integration:** delta's narrowing hint and churn's path filter ([8e6ca4b](https://github.com/maxgfr/codeindex/commit/8e6ca4bd2282d70a42da87dd7bbc7993b6421522))
* **integration:** drop mcp.ts searchIndex import left over from the merge ([a08497f](https://github.com/maxgfr/codeindex/commit/a08497fd50f768f9246940f8a8e205e03530c00d))
* **integration:** edit-safety's regex-tier premise after extract-imports ([a74af0f](https://github.com/maxgfr/codeindex/commit/a74af0f05be736d841642456b319e5a92a907708))
* **integration:** keep two tests' premises true after extract-imports ([15ac352](https://github.com/maxgfr/codeindex/commit/15ac3522dc1700ee2e19154e12b5c43bb070b948))
* **integration:** one --scope reading and one universe for grep ([0eaa51b](https://github.com/maxgfr/codeindex/commit/0eaa51b6ebff4c5655a3a3a432c0b096ab32e20a))
* **integration:** retry a pooled LSP query whose server died unseen ([7ea4710](https://github.com/maxgfr/codeindex/commit/7ea4710de3a05863472eeacd6377c07b1130f5a5))
* **literals:** read Go build variants as one holder, drop CI and manifest boilerplate ([088aa5e](https://github.com/maxgfr/codeindex/commit/088aa5ebb819e9649ccb622260fdbbcecdd21c52))
* **lsp:** anchor requests on the declared identifier ([b1516c8](https://github.com/maxgfr/codeindex/commit/b1516c8a19d819510d8a8b51ec5e9308e05c513c))
* **lsp:** report the server's own stderr when it fails to start ([789ce11](https://github.com/maxgfr/codeindex/commit/789ce11a8319daf83d0b4832528aacee3b69becf))
* **mcp:** answer ping during a tool call and honour cancellation ([c8ddfa4](https://github.com/maxgfr/codeindex/commit/c8ddfa41862ba2136dc47816c341b7b8b99ba4f6))
* **mcp:** keep deleted files out of watched sessions ([6f4f137](https://github.com/maxgfr/codeindex/commit/6f4f137aadfd26990fad530a9c370d34519b7f74))
* **mcp:** look symbols and profiles up by own key only ([91f5edc](https://github.com/maxgfr/codeindex/commit/91f5edc6c2560f10501174622ae74c6d73dc87e3))
* **mcp:** make every result honour the official SDK's schema contract ([17f41cd](https://github.com/maxgfr/codeindex/commit/17f41cdb7f113ab57e71e24e492de3b7169b202c))
* **mcp:** normalize file arguments and enforce enum-like options ([f169fa0](https://github.com/maxgfr/codeindex/commit/f169fa0177b644169fbfb2344586fed6723772e5))
* **mcp:** offer a persisted artifact only when it is the answer ([a608060](https://github.com/maxgfr/codeindex/commit/a608060e996635d6b604280964d38dacef0e2ff9))
* **mcp:** validate every tools/call before the repo is walked ([13fd914](https://github.com/maxgfr/codeindex/commit/13fd914c501773d58a4333099d1c1dd26b6075ab))
* **neighbors:** report every relation to a neighbour, strongest first ([eeb9241](https://github.com/maxgfr/codeindex/commit/eeb92411c2dff1bc172e6809a4fb2b1dffbcc6a1))
* **onboard:** take the tagline from the top of the README, not a release banner ([87763ea](https://github.com/maxgfr/codeindex/commit/87763eab5421d21b2087a7d5e65bb0f5585bdf47))
* **playground:** give the rules command the scan, so the literals gate is complete ([f8081e8](https://github.com/maxgfr/codeindex/commit/f8081e83ef1e2224759c20da58ce695e00b2a7a3))
* **repomap:** rank production code, and show each file's public surface first ([4052c52](https://github.com/maxgfr/codeindex/commit/4052c52464fe3203d41bcf591b70063cd0c65944))
* **resolution:** count the new language resolvers as supported ([268151e](https://github.com/maxgfr/codeindex/commit/268151ed511aacc6884c47bd5cb8814048a41bbc))
* **resolve:** fix Python roots and TS, Go and doc-link resolution gaps ([a79e1ef](https://github.com/maxgfr/codeindex/commit/a79e1ef9fc604310de19fe959c3d63d50cc419a3))
* **resolve:** Rust lib names, renamed deps, uniform paths and #[path] mods ([c7b3611](https://github.com/maxgfr/codeindex/commit/c7b361108ddc3cca8d06806279c00611b5ffdee1))
* **rewrite:** restate grep/rg/git grep faithfully, or refuse ([6e963bb](https://github.com/maxgfr/codeindex/commit/6e963bb04c633ae5523411cf964b8810fedb54b0))
* **rewrite:** smart case on fixed strings, refuse an empty path ([e825db7](https://github.com/maxgfr/codeindex/commit/e825db7292608ba36e82a2959139900030bf7edd))
* **rules:** gate literals on the full list and reject configs that check nothing ([9017eae](https://github.com/maxgfr/codeindex/commit/9017eae8a65b3035ac45b4dd44af4ff745d8a124))
* **rules:** stop reporting live package files and unimportable languages as orphans ([e64d0af](https://github.com/maxgfr/codeindex/commit/e64d0af23834d29709f4713ef9c6b1316b8c9898))
* **scan:** apply --scope/--include/--exclude inside the walk, as an intersection ([22894f7](https://github.com/maxgfr/codeindex/commit/22894f7daa495373868fac8980fb04ebf2fce1cb))
* **scip:** nest symbols by their real parent and map every kind ([ffd4b61](https://github.com/maxgfr/codeindex/commit/ffd4b61ee037ffd923f0e69c9bafef57bc370f55))
* **search:** demote fixture and snapshot trees below tests ([e69e12f](https://github.com/maxgfr/codeindex/commit/e69e12fe27438f9e0487479e45ab1e8e6ce42c32))
* **search:** index re-exports as prose, not as declarations ([6adce9d](https://github.com/maxgfr/codeindex/commit/6adce9ddfc67f8813e7ffaf07bea75fd15f47fdf)), closes [#1](https://github.com/maxgfr/codeindex/issues/1)
* **search:** let the stem bridge reach a word that is its own stem ([84385f4](https://github.com/maxgfr/codeindex/commit/84385f46f55a735ca905055213c054e1a4be9f61))
* **search:** make --rank graph a real, scale-free prior, and say it is a wash ([7e299f6](https://github.com/maxgfr/codeindex/commit/7e299f62b75564a96e17a8b5b7fac31883f8dc73))
* **search:** make --semantic honour --exact/--rank/--explain and keep lexical fields ([3bef7ff](https://github.com/maxgfr/codeindex/commit/3bef7ff33a64278e46684e4dc3bc513dd6275928))
* **search:** search a stopword that is the whole query or a declared name ([d46a603](https://github.com/maxgfr/codeindex/commit/d46a6035788a47b6af4050b93667af7b68507c2d))
* **search:** whole-number result limits everywhere, and "appears" for one term ([43b875f](https://github.com/maxgfr/codeindex/commit/43b875f5c6bf1d6923538d230b574355eff408b9))
* **symbols:** keep symbols named __proto__ in symbols.json ([47807d9](https://github.com/maxgfr/codeindex/commit/47807d9f84a1488939f60049b70640fa19ccdf43))
* **tests-map:** Go tests cover their package, and a test its namesake ([907158a](https://github.com/maxgfr/codeindex/commit/907158a025c78793cd35cb89ba988f3ad26d62e8))
* **viz:** keep mermaid node ids clear of flowchart keywords, label nodes by path ([e495d11](https://github.com/maxgfr/codeindex/commit/e495d1144826afab89382efd5afa9432835d6561))
* **walk:** keep build/out/target/tmp directories that git tracks ([3117448](https://github.com/maxgfr/codeindex/commit/3117448486556741d07a0adf127dfc546fa37c91))
* **walk:** skip in-repo file symlinks as aliases of their target ([2c83d25](https://github.com/maxgfr/codeindex/commit/2c83d2562aece851893cdbfa168e120d514e07b3))


### Features

* **analytics:** couple indexed files by confidence, rank only changed hotspots ([6f84f1e](https://github.com/maxgfr/codeindex/commit/6f84f1e3be4153052d384e1a4147d7367cbb1e84))
* **callers:** opt-in caller id per site (--with-caller, MCP withCaller) ([6adfefc](https://github.com/maxgfr/codeindex/commit/6adfefc8877e6b5e63c795f8a5fe8c9e5ca889b1))
* **callgraph:** overrides edges and dispatch, and deadcode honours them ([ba8bc68](https://github.com/maxgfr/codeindex/commit/ba8bc6877203cf520c1320f893231061879e54ca))
* **cli:** add `status`, a freshness report for the persisted index ([2de09cc](https://github.com/maxgfr/codeindex/commit/2de09cc397e159ee27ee5c935b76472c5b1b2ca5))
* **cli:** find, refs and outline commands ([b44fe61](https://github.com/maxgfr/codeindex/commit/b44fe6100cafbd75f99015ba1fac438026981e64))
* **delta:** serve the review over MCP and gate CI with --fail-on ([dfcced9](https://github.com/maxgfr/codeindex/commit/dfcced9e55b1b6f75d5035dfb49808b55dd8adad))
* **embed:** embed each symbol's doc comment and skip re-exports ([29da123](https://github.com/maxgfr/codeindex/commit/29da123d0a25d297fac12786c75b309aab3d99c2))
* **extract:** extract Vue, Svelte and Astro components from their script ([0f01302](https://github.com/maxgfr/codeindex/commit/0f01302c26f6a96607e4028a414f58c3f99f4c10))
* **extract:** honour a Python module's `__all__` ([4f1d3f6](https://github.com/maxgfr/codeindex/commit/4f1d3f61ecce673fd7ac7e13396c15f694592935))
* **extract:** index reStructuredText docs like markdown ([40ccbde](https://github.com/maxgfr/codeindex/commit/40ccbdeec995c9394efd14d30b6d38564a7c2a8a))
* **extract:** index TypeScript parameter properties and PHP promoted properties ([d22432e](https://github.com/maxgfr/codeindex/commit/d22432e03c060b847999469c31e5fedfffd8d711))
* **graph:** resolve soft refs only when they land on an in-repo file ([e97f12b](https://github.com/maxgfr/codeindex/commit/e97f12b7866f2ed26061483859e08069b2c5338e))
* **graph:** resolve soft refs only when they land on an in-repo file ([cbf64ac](https://github.com/maxgfr/codeindex/commit/cbf64acead37044b47b133d94a39282a3efad9cf))
* **grep:** export grepRepoEx and keep a timed-out answer consistent ([40a0f65](https://github.com/maxgfr/codeindex/commit/40a0f65cbb9902ad66e6494e6f0bdf813a707704))
* **hierarchy:** Go interface implementations by assertion and method set ([cd3499e](https://github.com/maxgfr/codeindex/commit/cd3499ea20dfc95003ec3e25b35442f09f66ecee))
* **mcp:** add a memory profile and place every tool in one ([414a39a](https://github.com/maxgfr/codeindex/commit/414a39a49b9afbe08347eaa9f26a5fbf71b04977))
* **mcp:** impact and neighbors tools ([a30c442](https://github.com/maxgfr/codeindex/commit/a30c442f4b6ffb791846db397e7804a08469b145))
* **mcp:** keep a member's parent in concise declarations ([868a900](https://github.com/maxgfr/codeindex/commit/868a9001e8cce01494851f73fd3dbf962fb46a65))
* **mcp:** send progress notifications during a call's scan phases ([5c47083](https://github.com/maxgfr/codeindex/commit/5c4708353c1f7a231ff9cb44160307de6db032b0))
* **navigation:** callpath <A> <B> and MCP call_path ([370cc78](https://github.com/maxgfr/codeindex/commit/370cc78fbcc8587e8207dbb6770a5f870e0b8eac))
* **navigation:** one symbol syntax, explained misses, honest CLI flags ([5632500](https://github.com/maxgfr/codeindex/commit/5632500941435613e4459ee2270f2fdd260fbc98))
* **navigation:** symbol-at file:line, on the CLI and as MCP symbol_at ([f52cb83](https://github.com/maxgfr/codeindex/commit/f52cb8317d3d474e80274eb5c73b41088bf7dfc8))
* **resolve:** import edges for Kotlin, Scala, Dart, Lua, shell and Elixir ([11c26f1](https://github.com/maxgfr/codeindex/commit/11c26f181d22446652e4d038eef1b1d9f022814c))
* review every feature for correctness, performance and new capabilities ([#22](https://github.com/maxgfr/codeindex/issues/22)) ([3ea8183](https://github.com/maxgfr/codeindex/commit/3ea818366f809d4fc1f8fd04a29287d745b89b07))
* **scan:** explain skipped paths with `scan --why` and `scan --skipped` ([6ae0363](https://github.com/maxgfr/codeindex/commit/6ae036395d426ce4a80d6ed41d75304db45bd996))
* **scip:** emit implementation relationships and package identity ([420ddf7](https://github.com/maxgfr/codeindex/commit/420ddf78ed555bba2b476e7f491df18cd00d16b3))
* **search:** split all-lowercase compound file names into corpus words ([c99098d](https://github.com/maxgfr/codeindex/commit/c99098d1abf168512b006c94b6b7362a0419242e))
* **workspaces:** check declared deps, report resolution health, fix detection gaps ([aafde96](https://github.com/maxgfr/codeindex/commit/aafde9628c37fb23fe5e43694bceabc51f93f79f))


### Performance Improvements

* **binders:** group defs once and intersect with import targets ([8d758a9](https://github.com/maxgfr/codeindex/commit/8d758a992e6e14e71a90c6f3b7679757be1688e0))
* **delta:** read the diff before the index, and leave the index out of it ([7cd5760](https://github.com/maxgfr/codeindex/commit/7cd57600ddd242d7b9d575ce9cf2a3bb95d4ab47))
* **edit:** skip the outline re-extraction for capped files ([113cfb3](https://github.com/maxgfr/codeindex/commit/113cfb37a5d1f25b47e68acec1c1eaa79cb9b7ae))
* **embed:** reuse stored vectors instead of re-embedding the corpus per search ([263d652](https://github.com/maxgfr/codeindex/commit/263d652abeaf398ce2200546e80941d61e9b1b94))
* **ignore:** answer gitignore rules without a full-path regex ([0edc2d5](https://github.com/maxgfr/codeindex/commit/0edc2d59c88c0dfe98c2f57ed6a46e64a2950570))
* **index:** prove freshness from freshness.json, not the 142MB cache.json ([0ec52df](https://github.com/maxgfr/codeindex/commit/0ec52df085bc94ca6a5cbfabd9c94894fda6a22f))
* **index:** restamp graph.json when only the commit moved ([a925f7b](https://github.com/maxgfr/codeindex/commit/a925f7baef277bd603f618a1d0ecce0c266e0b30))
* **lsp:** pool language-server sessions for the MCP server's lifetime ([88424cc](https://github.com/maxgfr/codeindex/commit/88424cc52a60a2666b4f1e729166c3cf964df539))
* **mcp:** forget only the edited file after a symbolic edit ([5369d44](https://github.com/maxgfr/codeindex/commit/5369d44206d665382dc5ac7f4e6efd402813632e))
* **mcp:** key every call on one canonical spelling of its repo ([f1e66cf](https://github.com/maxgfr/codeindex/commit/f1e66cfff18a3a0ad0cab4632c3a848491461d51))
* **mcp:** let --watch prove freshness instead of re-walking every call ([764e960](https://github.com/maxgfr/codeindex/commit/764e960097c4006b5d42bbd06cf6e7947e48dc65))
* **pool:** hash before extracting a stat-changed file ([ad9ae3a](https://github.com/maxgfr/codeindex/commit/ad9ae3a4e585213f8c9ecb20827df1f81a0e3984))
* **preload:** read a fresh index one artifact at a time ([4f25b51](https://github.com/maxgfr/codeindex/commit/4f25b5179bbc37f66e4f4825887531b5b33a7469))
* **resolve:** index Java types and C# namespace prefixes ([756f8b7](https://github.com/maxgfr/codeindex/commit/756f8b721a1c48b8b61a49073a70450006e440b5))
* **resolve:** sort only the manifests, not the whole file set ([23465aa](https://github.com/maxgfr/codeindex/commit/23465aaf0a836e81726182c79f0fe127c8b792b9))
* **scan:** let docs take the stat fastpath and read their text lazily ([b3170cf](https://github.com/maxgfr/codeindex/commit/b3170cfcd7da8f9091320a58291e848c21e96d61))
* **search:** score only candidate files and dress only the kept rows ([1e8c781](https://github.com/maxgfr/codeindex/commit/1e8c781d92666e4af8269d82a789f467f82e4285))

## [2.30.1](https://github.com/maxgfr/codeindex/compare/v2.30.0...v2.30.1) (2026-09-14)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([#20](https://github.com/maxgfr/codeindex/issues/20)) ([fa3abc6](https://github.com/maxgfr/codeindex/commit/fa3abc6d51a4f0927c8a124d4f875c8d7ff3defa))

# [2.30.0](https://github.com/maxgfr/codeindex/compare/v2.29.1...v2.30.0) (2026-09-08)


### Features

* **inventory:** share configurable walks and byte-aware text reads ([bc63c5c](https://github.com/maxgfr/codeindex/commit/bc63c5c47497b6070b584fdaa3a51f1fad08cc58))

## [2.29.1](https://github.com/maxgfr/codeindex/compare/v2.29.0...v2.29.1) (2026-09-07)


### Bug Fixes

* delete files ([97ad172](https://github.com/maxgfr/codeindex/commit/97ad172f6a0bcce70469b72a1c816b69b387c22d))

# [2.29.0](https://github.com/maxgfr/codeindex/compare/v2.28.6...v2.29.0) (2026-09-07)


### Features

* **engine:** harden runtime and validate LSP, benchmarks and Docker ([b0f41c1](https://github.com/maxgfr/codeindex/commit/b0f41c1e07d298d9eb59842e1efc17104e9f7166))

## [2.28.6](https://github.com/maxgfr/codeindex/compare/v2.28.5...v2.28.6) (2026-09-07)


### Bug Fixes

* **cache:** validate persisted records and speed up reference queries ([2724908](https://github.com/maxgfr/codeindex/commit/272490846c871e8705b5074b024027aa7917a068))

## [2.28.5](https://github.com/maxgfr/codeindex/compare/v2.28.4...v2.28.5) (2026-09-07)


### Bug Fixes

* **grammars:** bump tree-sitter grammars and re-vendor wasm ([#19](https://github.com/maxgfr/codeindex/issues/19)) ([07acb0a](https://github.com/maxgfr/codeindex/commit/07acb0a559007e600699d7cc8fc8cab651c3e924))

## [2.28.4](https://github.com/maxgfr/codeindex/compare/v2.28.3...v2.28.4) (2026-09-03)


### Bug Fixes

* **walk:** match git when trimming a gitfile path ([#18](https://github.com/maxgfr/codeindex/issues/18)) ([847010f](https://github.com/maxgfr/codeindex/commit/847010f5fe75104690165f131b066f7b4cff8959))

## [2.28.3](https://github.com/maxgfr/codeindex/compare/v2.28.2...v2.28.3) (2026-09-03)


### Bug Fixes

* validate the .git marker, and stop serving stale traversal caches ([#17](https://github.com/maxgfr/codeindex/issues/17)) ([9ff08f6](https://github.com/maxgfr/codeindex/commit/9ff08f641059396557f82e121e67301097e00bd2)), closes [#16](https://github.com/maxgfr/codeindex/issues/16)

## [2.28.2](https://github.com/maxgfr/codeindex/compare/v2.28.1...v2.28.2) (2026-09-02)


### Performance Improvements

* walker boundaries, batched worker dispatch, hot-path memos ([#16](https://github.com/maxgfr/codeindex/issues/16)) ([39aa752](https://github.com/maxgfr/codeindex/commit/39aa7524b55196e547b436c0a50ee7eca25ec146))

## [2.28.1](https://github.com/maxgfr/codeindex/compare/v2.28.0...v2.28.1) (2026-08-31)


### Bug Fixes

* harden runtime and accelerate indexing ([#15](https://github.com/maxgfr/codeindex/issues/15)) ([bea4af3](https://github.com/maxgfr/codeindex/commit/bea4af3493d629438a586d2329d40ae5f68b638f))

# [2.28.0](https://github.com/maxgfr/codeindex/compare/v2.27.1...v2.28.0) (2026-08-12)


### Bug Fixes

* **bench:** the repo cloner is clonePinned, not ensureRepo ([f4eab99](https://github.com/maxgfr/codeindex/commit/f4eab995505ed22e56b4462467cb776440ba03e7))
* **search:** index the right tree, and say when a query found nothing ([df2c9c3](https://github.com/maxgfr/codeindex/commit/df2c9c3b428f97711ea90bd5f1763301f230380e))


### Features

* **bench:** grade answer quality against the TypeScript compiler ([a2d8521](https://github.com/maxgfr/codeindex/commit/a2d852167ca77dbb24043be00b6056211f8d1e36))
* **bench:** run the answer-quality benchmark, and report what it says ([612870b](https://github.com/maxgfr/codeindex/commit/612870bf649dead00eecd7c1f41c3b080f81d71e))
* **lsp:** opt-in language-server tier for type-aware references ([a70ca0d](https://github.com/maxgfr/codeindex/commit/a70ca0d0f9895e1b378832ea2ab793c9a2d19428))
* **mcp:** tool profiles and a one-call project brief ([f73df3a](https://github.com/maxgfr/codeindex/commit/f73df3ac899bc7c0e0f5dd288f497fb568385e90))
* **query:** let the caller choose the payload, and score the row we were losing ([8f716a8](https://github.com/maxgfr/codeindex/commit/8f716a8247179c4a6581bf87417ac24a403f920c))

## [2.27.1](https://github.com/maxgfr/codeindex/compare/v2.27.0...v2.27.1) (2026-08-05)


### Bug Fixes

* **literals:** stop reporting vocabulary and coincidence as duplication ([3aed123](https://github.com/maxgfr/codeindex/commit/3aed123e2d5ae4c22340a33388552975b63ea4e9))

# [2.27.0](https://github.com/maxgfr/codeindex/compare/v2.26.0...v2.27.0) (2026-08-05)


### Bug Fixes

* **classify:** index terraform, solidity, zig and hcl in real scans ([0784eeb](https://github.com/maxgfr/codeindex/commit/0784eeb65cde52fbeacb4a9a70b5938926493a49))


### Features

* **literals:** report values with no single source of truth ([ac410b7](https://github.com/maxgfr/codeindex/commit/ac410b7c6aa4548d9e423ef675d9b5ce878b0bf0))

# [2.26.0](https://github.com/maxgfr/codeindex/compare/v2.25.2...v2.26.0) (2026-08-01)


### Features

* **playground:** open a local folder, and survive a rough network ([5249efb](https://github.com/maxgfr/codeindex/commit/5249efba621a83bce46d512b3ae3355c93e83f13))

## [2.25.2](https://github.com/maxgfr/codeindex/compare/v2.25.1...v2.25.2) (2026-08-01)


### Bug Fixes

* **playground:** stop a rate-limited load from freezing on a stale counter ([53ce749](https://github.com/maxgfr/codeindex/commit/53ce749219960965f5c28661bbc363ca4bee26bd))

## [2.25.1](https://github.com/maxgfr/codeindex/compare/v2.25.0...v2.25.1) (2026-08-01)


### Bug Fixes

* **playground:** repair the header wordmark, the card padding, and the palette ([fa549e9](https://github.com/maxgfr/codeindex/commit/fa549e98cfe45de45683dbd98d6ba2f0ead5c1b0))

# [2.25.0](https://github.com/maxgfr/codeindex/compare/v2.24.2...v2.25.0) (2026-08-01)


### Features

* **playground:** index everything by default, and adopt the site's design ([972ab68](https://github.com/maxgfr/codeindex/commit/972ab68fccbcb9d76c2d56a42e83840e34414443))

## [2.24.2](https://github.com/maxgfr/codeindex/compare/v2.24.1...v2.24.2) (2026-08-01)


### Bug Fixes

* **playground:** anchor the palette to the input, and stop claiming jsDelivr ([7c175e0](https://github.com/maxgfr/codeindex/commit/7c175e068c1631369bcd8f7b063e16d050b47644))
* **site:** deploy the playground after a release, not one release later ([8fb0260](https://github.com/maxgfr/codeindex/commit/8fb0260266509ff807d2208af51a841c597629ed))

## [2.24.1](https://github.com/maxgfr/codeindex/compare/v2.24.0...v2.24.1) (2026-08-01)


### Bug Fixes

* **site:** redeploy the playground when the engine bundle changes ([6f486fe](https://github.com/maxgfr/codeindex/commit/6f486fe50059008e34d7b3cf86bf89e97a4db991))

# [2.24.0](https://github.com/maxgfr/codeindex/compare/v2.23.0...v2.24.0) (2026-08-01)


### Features

* **browser:** publish the browser build as @maxgfr/codeindex/browser ([5a9b8fb](https://github.com/maxgfr/codeindex/commit/5a9b8fb2f7b6a7efa9f07db49f9705b80b0be2c7))

# [2.23.0](https://github.com/maxgfr/codeindex/compare/v2.22.1...v2.23.0) (2026-08-01)


### Features

* **playground:** run the engine in the browser, on a public repo ([#13](https://github.com/maxgfr/codeindex/issues/13)) ([6cd2dec](https://github.com/maxgfr/codeindex/commit/6cd2dec0ef249df28f982b47000d95497c0c8179))

## [2.22.1](https://github.com/maxgfr/codeindex/compare/v2.22.0...v2.22.1) (2026-07-31)


### Bug Fixes

* **extract:** index declarations inside an IIFE, and module constants on the regex tier ([891f7fb](https://github.com/maxgfr/codeindex/commit/891f7fb5378aa5174bc9db698eeeb4d473369a06))

# [2.22.0](https://github.com/maxgfr/codeindex/compare/v2.21.1...v2.22.0) (2026-07-30)


### Features

* **ast:** close the three recall gaps the ctags differential named ([dea75aa](https://github.com/maxgfr/codeindex/commit/dea75aad445634bc590e3ce148e06673c512a92b))

## [2.21.1](https://github.com/maxgfr/codeindex/compare/v2.21.0...v2.21.1) (2026-07-30)


### Bug Fixes

* **grammars:** ship tags.scm in the pull asset, and surface query status ([dab65b7](https://github.com/maxgfr/codeindex/commit/dab65b708e512865a9cfd70cfe148b99bff1162c))

# [2.21.0](https://github.com/maxgfr/codeindex/compare/v2.20.1...v2.21.0) (2026-07-30)


### Features

* **ast:** audit against each grammar's own tags.scm, and index record components ([bb4c52a](https://github.com/maxgfr/codeindex/commit/bb4c52aae1b0905f016d4db0bdd3011a90ca9859))
* **ast:** index type members, qualify parents, attach docs and full signatures ([1f764fa](https://github.com/maxgfr/codeindex/commit/1f764fac62a00f5cff05d100798998b35180d229))
* **grammars:** add a pull-only extended tier — Kotlin, Elixir, Zig, Solidity, HCL ([e70fcea](https://github.com/maxgfr/codeindex/commit/e70fceab1d9525d1cb5ef6aa8ba9619acfc20195))
* **graph:** resolve inheritance into edges, a type hierarchy and a symbol graph ([35fced5](https://github.com/maxgfr/codeindex/commit/35fced5fb3bca22abe187ac4cd93de16d4da7e3a))
* **search:** BM25F over six fields, prose indexing and a stem fallback ([2e9abf7](https://github.com/maxgfr/codeindex/commit/2e9abf7a52f74226d16c3577749adff2494ce56e))

## [2.20.1](https://github.com/maxgfr/codeindex/compare/v2.20.0...v2.20.1) (2026-07-25)


### Bug Fixes

* **bench:** correct harness comments that outlived what they described ([03c1eb4](https://github.com/maxgfr/codeindex/commit/03c1eb4bbcf1f9edee6aff1e5ee3264bfa84f599))

# [2.20.0](https://github.com/maxgfr/codeindex/compare/v2.19.1...v2.20.0) (2026-07-25)


### Features

* **walk:** stop capping at 20,000 files by default ([199bb48](https://github.com/maxgfr/codeindex/commit/199bb483ff1801742f19f54b91d0d4a078963ca2))

## [2.19.1](https://github.com/maxgfr/codeindex/compare/v2.19.0...v2.19.1) (2026-07-25)


### Bug Fixes

* **delta:** stop charging dangling risk for an import into an ignored tree ([1413198](https://github.com/maxgfr/codeindex/commit/14131980fa0bebd3f668c96f879e5bc571d27634))

# [2.19.0](https://github.com/maxgfr/codeindex/compare/v2.18.0...v2.19.0) (2026-07-25)


### Features

* **mcp:** declare outputSchema and emit structuredContent where it can conform ([443a699](https://github.com/maxgfr/codeindex/commit/443a69985a4fe8fcf3c85c5c0cf6b3118fa6658e))

# [2.18.0](https://github.com/maxgfr/codeindex/compare/v2.17.1...v2.18.0) (2026-07-25)


### Bug Fixes

* **cli:** teach the flag hoister about --workers, --index and --max-response-bytes ([315d9ca](https://github.com/maxgfr/codeindex/commit/315d9caa4eca6385ecb4b1c36064822bb501e838))
* **pool:** ask workers for the main thread's grammars, and bound a hung worker ([2fc4ec6](https://github.com/maxgfr/codeindex/commit/2fc4ec6de7e0b9dc67a0c5d433d359cf8c06c892))
* **sources:** stop shipping literal NUL bytes in TypeScript sources ([76ad826](https://github.com/maxgfr/codeindex/commit/76ad82614537f38a82195f558e018868cdbe7065))


### Features

* **graph:** delta review, impact and neighbors — the traversals consumers kept reimplementing ([08c5fd8](https://github.com/maxgfr/codeindex/commit/08c5fd8570fc64ff2e2b3faf88fe7eae2cf20453))
* **mcp:** bound oversized responses, expose the caps that already existed ([e46277a](https://github.com/maxgfr/codeindex/commit/e46277a0f11c96c699b46f5d14a8334dd6f0505b))
* **mcp:** negotiate the protocol, annotate the tools, validate the arguments ([5b686d5](https://github.com/maxgfr/codeindex/commit/5b686d5481c2a589deb396db4ec38350b81c2c91))


### Performance Improvements

* **cli:** reuse the persisted index in every read command ([9e82664](https://github.com/maxgfr/codeindex/commit/9e82664eb2a22fa5c09dec4772930abe29ecab8d))
* **extract:** fold four AST traversals into one, drop the discarded ones ([8ae58d2](https://github.com/maxgfr/codeindex/commit/8ae58d28e14ae7884da84fcbf65278bfb2cb955b))
* **mcp:** one walk per call, a bounded LRU, and a memoized caller index ([ef6353a](https://github.com/maxgfr/codeindex/commit/ef6353afe2a096190d01a299f77396ab0b89a276))
* **mcp:** skip the resource-link probe on responses that were not capped ([2ca6200](https://github.com/maxgfr/codeindex/commit/2ca6200b68e2838c82868c254dfc6131ea989f06))
* **pool:** extract across worker_threads, byte-identical to sequential ([c53258c](https://github.com/maxgfr/codeindex/commit/c53258ccf7510a44d0219b3458e403840a9ffd85))
* **scip:** assemble the protobuf into a growable Uint8Array, not a number[] ([8bbce52](https://github.com/maxgfr/codeindex/commit/8bbce52064d257cf77f210d231861b5233190e7e))

## [2.17.1](https://github.com/maxgfr/codeindex/compare/v2.17.0...v2.17.1) (2026-07-25)


### Bug Fixes

* **cli:** accept global flags before the subcommand ([75ccc7d](https://github.com/maxgfr/codeindex/commit/75ccc7d35fdb094200074bde2ad2306e30dd8f38))

# [2.17.0](https://github.com/maxgfr/codeindex/compare/v2.16.0...v2.17.0) (2026-07-25)


### Features

* **mcp:** pin one repo with --repo, add `rewrite`, fix grep --scope ([a205c34](https://github.com/maxgfr/codeindex/commit/a205c343b7ce254d8cb4eecec76442d24633da62))

# [2.16.0](https://github.com/maxgfr/codeindex/compare/v2.15.0...v2.16.0) (2026-07-24)


### Features

* **ast:** expose warmGrammars — the one-call AST warm-up consumers were missing ([af7011c](https://github.com/maxgfr/codeindex/commit/af7011c374a34bdcedf6da42fc6700c23ae5abd9))

# [2.15.0](https://github.com/maxgfr/codeindex/compare/v2.14.0...v2.15.0) (2026-07-24)


### Features

* **bench:** prime+preload codeindex MCP path for a symmetric measurement ([d1e1d92](https://github.com/maxgfr/codeindex/commit/d1e1d9294876b31615a304cbdcf07a056ef5091d))


### Performance Improvements

* **mcp:** preload the persisted .codeindex index on first tool call ([78deb48](https://github.com/maxgfr/codeindex/commit/78deb48083ceb343765be02f90ad66ccf5e037db))

# [2.14.0](https://github.com/maxgfr/codeindex/compare/v2.13.0...v2.14.0) (2026-07-24)


### Bug Fixes

* **ast:** re-derive the MCP grammar warm per call, not once per repo path ([cdef284](https://github.com/maxgfr/codeindex/commit/cdef2845b18f21fe5ed3d56af85efab4a29f0634))
* **bench:** assert non-optional section slices in the smoke test (strict typecheck) ([93538cb](https://github.com/maxgfr/codeindex/commit/93538cbb95fdd5eac75d498e784409e7fcd2a367))
* **bench:** fairness and robustness fixes from live end-to-end validation ([7d77a28](https://github.com/maxgfr/codeindex/commit/7d77a28b290d9ee5cd5001275876b48d523f427e))
* **bench:** gate serena and graphify off oversized monorepos (next.js) ([4f9bad3](https://github.com/maxgfr/codeindex/commit/4f9bad3d4d7be794c9cebb1ec8793403d00fa0d5))
* **mcp:** refresh scan_summary commit after a git HEAD move on an unchanged worktree ([e3420e5](https://github.com/maxgfr/codeindex/commit/e3420e522d1c851146e84c78124f50bdd7d4a390))


### Features

* **bench:** add MCP adapters and detection for serena, graphify, falcon ([0d7c186](https://github.com/maxgfr/codeindex/commit/0d7c186bd811c02c2924d0ab4ba5ee7ddd42eb2d))
* **bench:** add MCP stdio client and standalone probe child ([f10a5ac](https://github.com/maxgfr/codeindex/commit/f10a5acbd7dc8c951b887f3ffa82f92f260f6b6d))
* **bench:** wire MCP scenarios into the orchestrator and embed methodology ([171aed6](https://github.com/maxgfr/codeindex/commit/171aed6715cdb864fdcabe89fc1b5c6742949af9))
* **engine:** split buildIndexArtifacts into scan + buildArtifactsFromScan ([8dcce08](https://github.com/maxgfr/codeindex/commit/8dcce08f87ef27e3e18d14a8e7c9e35d656cf981))
* **grammars:** slim pull/cache tier + shared-cache resolution + per-release asset ([013b762](https://github.com/maxgfr/codeindex/commit/013b762586ee1af448ae89386a04e017a355a2f6))
* **mcp:** optional serverInfo override on runMcpServer ([00e3af7](https://github.com/maxgfr/codeindex/commit/00e3af7b9f3e1f611ea0667fbac33eb9b439f7d9))
* **scan:** change-tracking flags + precomputedWalk on RepoScan ([e50db6b](https://github.com/maxgfr/codeindex/commit/e50db6b4998d40aa39505d73dfc20717aa20b254))


### Performance Improvements

* **ast:** warm only the grammars for languages present ([f596654](https://github.com/maxgfr/codeindex/commit/f59665468863ede1ee446a2fd231eb5d97113ae9))
* **cli:** index fastpath — reuse on-disk artifacts when the scan is unchanged ([a9fae84](https://github.com/maxgfr/codeindex/commit/a9fae849699a5736adbaf9facd175c48a1437aab))
* **engine:** shared per-scan derived-structure cache ([455b30f](https://github.com/maxgfr/codeindex/commit/455b30fbd85301174bc252117df0946cf5c7c36b))
* **mcp:** session-level scan + artifacts memoization behind the stat oracle ([a8790db](https://github.com/maxgfr/codeindex/commit/a8790dbfb1b3243f3a1f0b1330b07e0ad5d3f30e))
* **walk:** dirent-typed walk — one lstat per entry, zero stats for ignored dirs ([47a8de7](https://github.com/maxgfr/codeindex/commit/47a8de7fe9f3cb5c2aa98c3507100501ebddf90a))

# [2.13.0](https://github.com/maxgfr/codeindex/compare/v2.12.0...v2.13.0) (2026-07-24)


### Bug Fixes

* **embed:** validate a custom-URL model.json before writing it ([4fd8e35](https://github.com/maxgfr/codeindex/commit/4fd8e35839d9c8cbbc266f6a901f7887082bfd9f))
* **extract:** stop capturing 'extends' as the class name of an anonymous default class export ([5c9d05b](https://github.com/maxgfr/codeindex/commit/5c9d05bc1db5404ab06bf7cb812e01ae087f94e4)), closes [#11](https://github.com/maxgfr/codeindex/issues/11)
* **walk:** exclude .codeindex from the index ([c62940f](https://github.com/maxgfr/codeindex/commit/c62940f908ac5f60be88db5dfbea88bcb489b1a6))


### Features

* **engine:** export the EmbedPullTarget type ([f088a29](https://github.com/maxgfr/codeindex/commit/f088a29220f63bb97d4006eb8648992a2aab2773))
* **scan:** configurable per-file call cap (maxCallsPerFile) ([73f864d](https://github.com/maxgfr/codeindex/commit/73f864da696d5cdc6f6a983877a37657d749f98d)), closes [#10](https://github.com/maxgfr/codeindex/issues/10)
* **walk:** replaceable ignore-directory set (ignoreDirs) ([8b4c052](https://github.com/maxgfr/codeindex/commit/8b4c052596d1d722b349ae21d60e023306b9bde3)), closes [#10](https://github.com/maxgfr/codeindex/issues/10) [#10](https://github.com/maxgfr/codeindex/issues/10)


### Performance Improvements

* **mcp:** memoize the static embed model across requests ([7ac4ce9](https://github.com/maxgfr/codeindex/commit/7ac4ce92d328f7ab7d422ff56bc1d8d0eb2fe16c))

# [2.12.0](https://github.com/maxgfr/codeindex/compare/v2.11.1...v2.12.0) (2026-07-23)


### Bug Fixes

* **docker:** ship docs/SEMANTIC.md referenced by MIGRATION.md ([4563004](https://github.com/maxgfr/codeindex/commit/4563004e598608f6c1aa2913b8be8fa639ef9b63))
* **extract:** export-alias symbols cite the original declaration's line ([c3f4c69](https://github.com/maxgfr/codeindex/commit/c3f4c69bdcb063f75a77ea0251db33003f603fdf)), closes [#9](https://github.com/maxgfr/codeindex/issues/9)
* **pkg:** ship docs/SEMANTIC.md in the npm tarball ([584ee1f](https://github.com/maxgfr/codeindex/commit/584ee1f399b4695585a830e8910489345fa686c5))


### Features

* **callers:** add buildRawCallerIndex for ungated raw recall ([#8](https://github.com/maxgfr/codeindex/issues/8)) ([4ef2553](https://github.com/maxgfr/codeindex/commit/4ef2553b9368d2adb14dd2c950a5509450cd9f71))
* **embed:** default pull URL with sha256 verification ([5e74ba0](https://github.com/maxgfr/codeindex/commit/5e74ba0f6e6ef55f3c741a021f1800088be43e15))
* **embed:** official static model conversion toolchain ([b0430cf](https://github.com/maxgfr/codeindex/commit/b0430cff1498ff8c8716c0d1c56183f8ab771618))
* **mcp:** report effective search tier instead of degrading silently ([acc158f](https://github.com/maxgfr/codeindex/commit/acc158f9df9a6706c1318f3b3aa75a6f7e3b8a79))


### Performance Improvements

* **mcp:** memoize the embedding index across server requests ([0c47a72](https://github.com/maxgfr/codeindex/commit/0c47a72960c171f6f03f4618c3aa65ddea88d053))

## [2.11.1](https://github.com/maxgfr/codeindex/compare/v2.11.0...v2.11.1) (2026-07-23)


### Bug Fixes

* **extract:** emit export-alias symbols from extractSymbols too ([a730cc4](https://github.com/maxgfr/codeindex/commit/a730cc455de2e3b7eb86710635fd8e3b7d41a5b0))
* **extract:** stop emitting C/C++ function definitions as call sites ([994cd7f](https://github.com/maxgfr/codeindex/commit/994cd7f1b460e48d517f43d5ab31ce7808f6da73))
* **extract:** suppress only the definition's own token when excluding self-calls ([0cd8b8a](https://github.com/maxgfr/codeindex/commit/0cd8b8a75827995643e144d29af01119def5e84d))

# [2.11.0](https://github.com/maxgfr/codeindex/compare/v2.10.0...v2.11.0) (2026-07-23)


### Bug Fixes

* **embed-image:** cap request body and batch size on the embedding server ([67c28cd](https://github.com/maxgfr/codeindex/commit/67c28cd9d19398b237c0e98fdb85eb690a9d598b))
* **extract:** emit symbols for export aliases ([7fcb94d](https://github.com/maxgfr/codeindex/commit/7fcb94dbc3059e8adbae4f2dab3a91343b8e4cf4))


### Features

* **embed:** containerized HTTP embedding endpoint tier ([971b922](https://github.com/maxgfr/codeindex/commit/971b922ca5d79f5323416d321d312c67eaccf4e0))

# [2.10.0](https://github.com/maxgfr/codeindex/compare/v2.9.0...v2.10.0) (2026-07-23)


### Features

* **embed:** deterministic static-embedding tier with RRF-fused semantic search ([38126f2](https://github.com/maxgfr/codeindex/commit/38126f2701887c59445576d3d8e9e3dda452dafe))

# [2.9.0](https://github.com/maxgfr/codeindex/compare/v2.8.1...v2.9.0) (2026-07-23)


### Features

* **search:** trigram fuzzy fallback for unmatched query terms ([0f1f6f3](https://github.com/maxgfr/codeindex/commit/0f1f6f37506ed4ee20c082d832ee11cdb43b80ab))

## [2.8.1](https://github.com/maxgfr/codeindex/compare/v2.8.0...v2.8.1) (2026-07-23)


### Bug Fixes

* **scip:** pin the golden's tool version so release bumps cannot invalidate it ([3a61bfb](https://github.com/maxgfr/codeindex/commit/3a61bfb510c9d86e83c9ae29c824b120e581dd13))

# [2.8.0](https://github.com/maxgfr/codeindex/compare/v2.7.0...v2.8.0) (2026-07-23)


### Bug Fixes

* **scip:** declare per-document UTF-16 position encoding ([779c54b](https://github.com/maxgfr/codeindex/commit/779c54bf20e92ad6125c7629cfbe767a6f5c9757))


### Features

* **scip:** SCIP index export with a hand-rolled zero-dep protobuf encoder ([87d93b8](https://github.com/maxgfr/codeindex/commit/87d93b81cb55e807cbba9bfc558733bf4dd9e9a1))

# [2.7.0](https://github.com/maxgfr/codeindex/compare/v2.6.0...v2.7.0) (2026-07-22)


### Bug Fixes

* **types:** drop the NodeJS namespace reference from the public declarations ([cc38559](https://github.com/maxgfr/codeindex/commit/cc385592fbf2767251f5be4183a3c23e23a6ffb3))


### Features

* **pkg:** expose the engine as an importable npm library ([1ab3020](https://github.com/maxgfr/codeindex/commit/1ab30208116e82dbc5e0e00c9f70e3645c3d7f30))

# [2.6.0](https://github.com/maxgfr/codeindex/compare/v2.5.0...v2.6.0) (2026-07-22)


### Features

* **ast:** tree-sitter grammars for scala, bash, and lua ([c9cb760](https://github.com/maxgfr/codeindex/commit/c9cb760af831b7acdd9468f3b39293097492ee24))

# [2.5.0](https://github.com/maxgfr/codeindex/compare/v2.4.0...v2.5.0) (2026-07-22)


### Features

* **categorize:** archive/executable extensions as assets, astro language ([dfbf6ac](https://github.com/maxgfr/codeindex/commit/dfbf6ac4245fb23ceefd8b37fc4216f48ed57008)), closes [#6](https://github.com/maxgfr/codeindex/issues/6)
* dead-code tiers, cyclomatic complexity × churn risk, mermaid diagrams ([44fdb58](https://github.com/maxgfr/codeindex/commit/44fdb588b7d60a52932851e81836fa784ad2382f))
* **extract:** call-site receivers and JS/TS export parity (extractor v6) ([e0533ae](https://github.com/maxgfr/codeindex/commit/e0533aec88e08d2e009addf839c1dee7b468a4ee)), closes [#1](https://github.com/maxgfr/codeindex/issues/1)
* **grep:** negation globs with identical semantics on both backends ([e1b7d45](https://github.com/maxgfr/codeindex/commit/e1b7d459d02fc7b9afdc62f3ff581e23eb38927c)), closes [#3](https://github.com/maxgfr/codeindex/issues/3)
* keyless BM25 search, architecture rules, recall-oriented caller index ([f1096a6](https://github.com/maxgfr/codeindex/commit/f1096a6aacea7318fbacdee0ba272c9679cef64f)), closes [#4](https://github.com/maxgfr/codeindex/issues/4) [#4](https://github.com/maxgfr/codeindex/issues/4) [#7](https://github.com/maxgfr/codeindex/issues/7)
* **resolve:** SFC/HTML import candidates and bare tsconfig extends ([70db135](https://github.com/maxgfr/codeindex/commit/70db135e3fa687a65b1af939fe5565bcd4d6d869)), closes [#5](https://github.com/maxgfr/codeindex/issues/5)
* **walk:** count and surface excluded files on WalkResult and RepoScan ([0e0418d](https://github.com/maxgfr/codeindex/commit/0e0418d33d752eba3638370c230e91d3682b11e9)), closes [#6](https://github.com/maxgfr/codeindex/issues/6)
* **workspaces:** uv workspaces, Composer path repos, Gradle includes, nested globs, descriptions, warnings ([b161d82](https://github.com/maxgfr/codeindex/commit/b161d820e77ed449682c1fa886a87a42971d993b)), closes [#2](https://github.com/maxgfr/codeindex/issues/2) [#6](https://github.com/maxgfr/codeindex/issues/6)

# [2.4.0](https://github.com/maxgfr/codeindex/compare/v2.3.0...v2.4.0) (2026-07-22)


### Features

* symbolic editing and project memories (Serena-parity, static edition) ([d363003](https://github.com/maxgfr/codeindex/commit/d363003acbf077ec9c7d9ca894585408059d82d1))

# [2.3.0](https://github.com/maxgfr/codeindex/compare/v2.2.0...v2.3.0) (2026-07-22)


### Features

* **query:** symbol overview, name-path lookup and tiered references ([7d95498](https://github.com/maxgfr/codeindex/commit/7d954988dd472e1c0495f3c9ba740bf2e17944c1))

# [2.2.0](https://github.com/maxgfr/codeindex/compare/v2.1.0...v2.2.0) (2026-07-22)


### Features

* change coupling, hotspot ranking and token-budgeted repo map ([3879f41](https://github.com/maxgfr/codeindex/commit/3879f41a1244a4fa39d6b16be1963c37fc0a6042)), closes [hi#leverage](https://github.com/hi/issues/leverage)

# [2.1.0](https://github.com/maxgfr/codeindex/compare/v2.0.1...v2.1.0) (2026-07-22)


### Features

* **cli:** build the CLI wrapper from TypeScript ([d39c000](https://github.com/maxgfr/codeindex/commit/d39c0006fb95bac853535e1fb0152b0e09c1164b))

## [2.0.1](https://github.com/maxgfr/codeindex/compare/v2.0.0...v2.0.1) (2026-07-22)


### Bug Fixes

* adversarial-review findings across the new surfaces ([867b626](https://github.com/maxgfr/codeindex/commit/867b62667778cde5e32288a8d18c3c148e895ade))

# [2.0.0](https://github.com/maxgfr/codeindex/compare/v1.1.1...v2.0.0) (2026-07-22)


* fix(engine)!: pure library bundle, CLI moved to a static wrapper ([2216445](https://github.com/maxgfr/codeindex/commit/2216445da21ce55910fdd92ebb936080090eba49))


### BREAKING CHANGES

* run the CLI as `node scripts/cli.mjs <cmd>` (or the
codeindex bin) — executing engine.mjs directly no longer dispatches commands.

## [1.1.1](https://github.com/maxgfr/codeindex/compare/v1.1.0...v1.1.1) (2026-07-22)


### Bug Fixes

* **ignore:** full fnmatch conformance with git check-ignore ([0e82ec8](https://github.com/maxgfr/codeindex/commit/0e82ec824517231312dd2bbdab0b0b9fb274ed1e))

# [1.1.0](https://github.com/maxgfr/codeindex/compare/v1.0.0...v1.1.0) (2026-07-22)


### Features

* **cli:** single-pass index command with incremental cache ([4b8f7e3](https://github.com/maxgfr/codeindex/commit/4b8f7e3737fe40e614bda406b192d1542ec4a1ce))

# 1.0.0 (2026-07-22)


### Features

* bootstrap engine core extracted from ultraindex 5.1.0 ([921c927](https://github.com/maxgfr/codeindex/commit/921c92799b03f4465da2463c8e7266b6b6242d8e))
* superset tier — callers, churn, categorize, workspaces, grep, C/C++ AST, MCP server ([1c7c44a](https://github.com/maxgfr/codeindex/commit/1c7c44aee5c161c955b247b5bedb54362a930175))
* **walk:** honor .gitignore and guard symlink escapes ([78950c7](https://github.com/maxgfr/codeindex/commit/78950c708dca747ed3b0c2b0f6789675888fa74c))
