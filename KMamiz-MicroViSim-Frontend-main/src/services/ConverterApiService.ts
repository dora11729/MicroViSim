import Config from "../../Config";
import {
  ConverterResult,
  ConverterRunOptions,
} from "../entities/TConverter";

export default class ConverterApiService {
  private static instance?: ConverterApiService;
  static getInstance = () => this.instance || (this.instance = new this());

  private readonly prefix = `${Config.apiPrefix}/converter`;

  async run(csvFile: File, options: ConverterRunOptions): Promise<ConverterResult> {
    const form = new FormData();
    form.append("csv", csvFile);
    form.append("options", JSON.stringify(options));

    const res = await fetch(`${this.prefix}/run`, { method: "POST", body: form });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error ?? "Converter failed");
    }
    return res.json();
  }
}
