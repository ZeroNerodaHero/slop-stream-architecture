import archChan from '@/assets/models/arch-chan.inp?url';
import archChanPicture from '@/assets/models/arch-chan.jpg?url';
import { api, type DemoModel } from '@/infra/api';

interface BuiltInModel extends DemoModel {
  file: string;
  picture: string;
}

const versionOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);

export const BUILT_IN_MODELS: readonly BuiltInModel[] = [
  {
    id: 'arch-chan',
    name: 'arch-chan',
    author: 'ravioli mavioli',
    licence: 'cc0',
    vrm: '',
    bytes: 4101170,
    v: versionOf(archChan),
    thumb: true,
    file: archChan,
    picture: archChanPicture
  }
];

const builtIn = (id: string) => BUILT_IN_MODELS.find((model) => model.id === id);

export const withBuiltIns = (listed: readonly DemoModel[]): DemoModel[] => [...BUILT_IN_MODELS, ...listed.filter((model) => !builtIn(model.id))];

export const demoFileUrl = (model: Pick<DemoModel, 'id' | 'v'>): string => builtIn(model.id)?.file ?? api.demoModelUrl(model);

export const demoPictureUrl = (model: Pick<DemoModel, 'id' | 'v'>): string => builtIn(model.id)?.picture ?? api.demoModelThumbUrl(model);
