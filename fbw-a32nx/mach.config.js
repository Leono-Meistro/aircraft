const imagePlugin = require('esbuild-plugin-inline-image');
const postCssPlugin = require('esbuild-style-plugin-v2');
const tailwind = require('tailwindcss');
const postCssColorFunctionalNotation = require('postcss-color-functional-notation');
const postCssInset = require('postcss-inset');
const path = require('path');
const { generateInstrumentsMetadata, typecheckingPlugin } = require('#build-utils');

// process.env.FBW_TYPECHECK = "1";

/** @type { import('@synaptic-simulations/mach').MachConfig } */
module.exports = {
  packageName: 'A32NX',
  packageDir: 'out/flybywire-aircraft-a320-neo',
  plugins: [
    imagePlugin({ limit: -1 }),
    postCssPlugin({
      extract: true,
      postcss: {
        plugins: [
          tailwind('../fbw-common/src/systems/instruments/src/EFB/tailwind.config.js'),

          // transform: hsl(x y z / alpha) -> hsl(x, y, z, alpha)
          postCssColorFunctionalNotation(),

          // transform: inset: 0; -> top/right/left/bottom: 0;
          postCssInset(),
        ],
      },
    }),
    typecheckingPlugin(),
  ],
  instruments: [
    msfsAvionicsInstrument('Clock'),
    msfsAvionicsInstrument('EWD'),
    msfsAvionicsInstrument('FCU'),
    msfsAvionicsInstrument('MCDU', 'McduBaseInstrument.ts'),
    msfsAvionicsInstrument('ND'),
    msfsAvionicsInstrument('OANC'),
    msfsAvionicsInstrument('PFD'),

    reactInstrument('SD'),
    reactInstrument('DCDU'),
    reactInstrument('RTPI'),
    reactInstrument('RMP'),
    reactInstrument('ISIS'),
    reactInstrument('BAT'),
    reactInstrument('ATC'),
    reactInstrument('EFB', ['/Pages/VCockpit/Instruments/Shared/Map/MapInstrument.html'], [1430, 1000], true),
  ],
};

function msfsAvionicsInstrument(name, index = 'instrument.tsx', dimensions, makeAvailableAsRemote = false) {
  return {
    name,
    dimensions: dimensions ? { width: dimensions[0], height: dimensions[1] } : undefined,
    makeAvailableAsRemote,
    index: `src/systems/instruments/src/${name}/${index}`,
    simulatorPackage: {
      type: 'baseInstrument',
      templateId: `A32NX_${name}`,
      mountElementId: `${name}_CONTENT`,
      fileName: name.toLowerCase(),
      imports: ['/JS/dataStorage.js'],
    },
  };
}

function reactInstrument(name, additionalImports, dimensions, makeAvailableAsRemote = false) {
  return {
    name,
    dimensions: dimensions ? { width: dimensions[0], height: dimensions[1] } : undefined,
    makeAvailableAsRemote,
    index: `src/systems/instruments/src/${name}/index.tsx`,
    simulatorPackage: {
      type: 'react',
      isInteractive: false,
      fileName: name.toLowerCase(),
      imports: ['/JS/dataStorage.js', '/JS/fbw-a32nx/A32NX_Simvars.js', ...(additionalImports ?? [])],
    },
  };
}

void generateInstrumentsMetadata(module.exports.instruments, module.exports.packageName, path.join(__dirname, module.exports.packageDir));
