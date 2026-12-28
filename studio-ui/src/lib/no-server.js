// Stands in for the parts of abc-service.js that only the server may use.
const no = () => { throw new Error('This part runs on the server only'); };
export default {};
export const execa = no, validateAbcNotation = no, getAbc2midiBinary = no;
