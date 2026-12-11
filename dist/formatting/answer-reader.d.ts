export interface AnswerReaderOptions {
    readonly summarySize: number;
    readonly detailSize: number;
    readonly question?: string;
}
export interface AnswerView {
    readonly kind: 'text' | 'original' | 'summary' | 'excerpt';
    readonly text: string;
    /** 一条自足的详细摘要。有新的信息可读时才提供。 */
    readonly detail?: string;
}
/** 通用的两层摘要。两层都从整份回答选取信息，正文原样留在宿主。 */
export declare function readLongAnswer(source: string, options: AnswerReaderOptions): AnswerView;
