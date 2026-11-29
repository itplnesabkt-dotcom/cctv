import Papa from 'papaparse';

interface CsvWorkerRequest {
  id: number;
  csvText: string;
}

self.onmessage = (event: MessageEvent<CsvWorkerRequest>) => {
  const { id, csvText } = event.data;
  try {
    const result = Papa.parse(csvText, {
      header: false,
      delimiter: ',',
      skipEmptyLines: true,
    });
    if (result.errors && result.errors.length > 0 && (!result.data || result.data.length === 0)) {
      self.postMessage({ id, error: result.errors[0].message || 'CSV parse error' });
      return;
    }
    self.postMessage({ id, rows: result.data as any[][] });
  } catch (err: any) {
    self.postMessage({ id, error: err?.message || 'CSV parse error' });
  }
};
